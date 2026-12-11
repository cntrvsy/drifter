import { FetchFn } from './cloudflare';
import {
  ActionResult,
  ControlPlaneAction,
  DrifterConfig,
  DrifterEnv,
  ObservabilityAuditFinding,
  ScriptSnapshot,
  WafSnapshot,
} from './types';

export const SNAPSHOT_PREFIX = 'snapshot:script:';
export const SCRIPT_DISABLED_PREFIX = 'disabled:script:';
export const WAF_SNAPSHOT_KEY = 'snapshot:waf';

interface CloudflareRestEnvelope<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
}

export interface ScriptSettingsResult {
  observability?: {
    enabled?: boolean;
    head_sampling_rate?: number;
    logs?: {
      enabled?: boolean;
      head_sampling_rate?: number;
      invocation_logs?: boolean;
      persist?: boolean;
    };
    traces?: {
      enabled?: boolean;
      head_sampling_rate?: number;
      persist?: boolean;
    };
  };
  [key: string]: unknown;
}

export interface RestoreResult {
  scriptName: string;
  snapshotFound: boolean;
  fullyRestored: boolean;
  results: ActionResult[];
}

async function cfRestRequest<T>(
  url: string,
  token: string,
  permissionHint: string,
  pathForError: string,
  init: RequestInit = {},
  fetchFn: FetchFn = fetch
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetchFn(url, {
    ...init,
    headers,
  });

  if (response.status === 401 || response.status === 403) {
    const text = await response.text();
    throw new Error(
      `Cloudflare API ${response.status} on ${init.method ?? 'GET'} ${pathForError} (${permissionHint}): ${text}`
    );
  }

  const raw = await response.text();
  let parsed: CloudflareRestEnvelope<T> | null = null;
  try {
    parsed = JSON.parse(raw) as CloudflareRestEnvelope<T>;
  } catch {
    if (!response.ok) {
      throw new Error(`Cloudflare API HTTP ${response.status} on ${pathForError}: ${raw}`);
    }
    throw new Error(`Invalid JSON from Cloudflare API on ${pathForError}: ${raw}`);
  }

  if (!response.ok || !parsed.success) {
    const errDetail = parsed.errors?.length ? JSON.stringify(parsed.errors) : raw;
    throw new Error(`Cloudflare API error (${response.status}) on ${pathForError}: ${errDetail}`);
  }

  return parsed.result as T;
}

async function cfRest<T>(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  path: string,
  init: RequestInit = {},
  fetchFn: FetchFn = fetch
): Promise<T> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}${path}`;
  return cfRestRequest<T>(
    url,
    env.CLOUDFLARE_API_TOKEN,
    'verify CLOUDFLARE_API_TOKEN has "Workers: Editor" permission, or "Workers: Metadata Read-Only" for read-only audits',
    path,
    init,
    fetchFn
  );
}

async function cfZoneRest<T>(
  env: Pick<DrifterEnv, 'CLOUDFLARE_API_TOKEN'>,
  zoneId: string,
  path: string,
  init: RequestInit = {},
  fetchFn: FetchFn = fetch
): Promise<T> {
  const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}${path}`;
  return cfRestRequest<T>(
    url,
    env.CLOUDFLARE_API_TOKEN,
    'verify CLOUDFLARE_API_TOKEN has "Zone: Zone WAF: Edit" permission',
    path,
    init,
    fetchFn
  );
}

export async function listWorkerScripts(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  fetchFn: FetchFn = fetch
): Promise<string[]> {
  const scripts = await cfRest<Array<{ id?: string }>>(env, '/workers/scripts', { method: 'GET' }, fetchFn);
  if (!Array.isArray(scripts)) return [];
  return scripts.map((s) => s.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export async function getScriptSettings(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  scriptName: string,
  fetchFn: FetchFn = fetch
): Promise<ScriptSettingsResult> {
  return cfRest<ScriptSettingsResult>(
    env,
    `/workers/scripts/${encodeURIComponent(scriptName)}/script-settings`,
    { method: 'GET' },
    fetchFn
  );
}

function effectiveSamplingRate(
  sectionEnabled: boolean | undefined,
  sectionRate: number | undefined,
  rootRate: number | undefined
): number {
  if (!sectionEnabled) return 0;
  if (typeof sectionRate === 'number' && Number.isFinite(sectionRate)) return sectionRate;
  if (typeof rootRate === 'number' && Number.isFinite(rootRate)) return rootRate;
  return 1.0; // Cloudflare defaults head_sampling_rate to 1.0 (100%) when omitted
}

export async function auditObservability(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  config: DrifterConfig,
  fetchFn: FetchFn = fetch
): Promise<ObservabilityAuditFinding[]> {
  const scriptNames = await listWorkerScripts(env, fetchFn);
  const targets = scriptNames.filter((name) => !config.protectedScripts.has(name));
  const findings: ObservabilityAuditFinding[] = [];

  const batchSize = 5;
  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      batch.map(async (scriptName) => ({
        scriptName,
        settings: await getScriptSettings(env, scriptName, fetchFn),
      }))
    );

    for (const item of settled) {
      if (item.status !== 'fulfilled') continue;
      const { scriptName, settings } = item.value;
      const obs = settings.observability;
      if (!obs || obs.enabled !== true) continue;

      const rootRate = obs.head_sampling_rate;
      const logsEnabled = obs.logs?.enabled ?? true;
      const logsSamplingRate = effectiveSamplingRate(logsEnabled, obs.logs?.head_sampling_rate, rootRate);
      const tracesEnabled = obs.traces?.enabled ?? false;
      const tracesSamplingRate = effectiveSamplingRate(tracesEnabled, obs.traces?.head_sampling_rate, rootRate);

      if (logsSamplingRate >= 0.5 || tracesSamplingRate >= 0.5) {
        const parts: string[] = [];
        if (logsSamplingRate >= 0.5) {
          parts.push(`logs=${Math.round(logsSamplingRate * 100)}%`);
        }
        if (tracesSamplingRate >= 0.5) {
          parts.push(`traces=${Math.round(tracesSamplingRate * 100)}%`);
        }
        findings.push({
          scriptName,
          enabled: true,
          logsSamplingRate,
          tracesSamplingRate,
          reason: `High-sampling Observability enabled (${parts.join(', ')})`,
        });
      }
    }
  }

  return findings;
}

async function captureScriptSnapshot(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN' | 'DRIFTER_CONTROL'>,
  scriptName: string,
  reason: string,
  fetchFn: FetchFn
): Promise<void> {
  const snapshotKey = `${SNAPSHOT_PREFIX}${scriptName}`;
  const existing = await env.DRIFTER_CONTROL.get(snapshotKey);
  if (existing !== null) {
    return;
  }

  const encoded = encodeURIComponent(scriptName);
  const [settingsRes, schedulesRes, subdomainRes] = await Promise.allSettled([
    getScriptSettings(env, scriptName, fetchFn),
    cfRest<{ schedules?: Array<{ cron: string }> } | Array<{ cron: string }>>(
      env,
      `/workers/scripts/${encoded}/schedules`,
      { method: 'GET' },
      fetchFn
    ),
    cfRest<{ enabled: boolean; previews_enabled?: boolean }>(
      env,
      `/workers/scripts/${encoded}/subdomain`,
      { method: 'GET' },
      fetchFn
    ),
  ]);

  const rawSchedules =
    schedulesRes.status === 'fulfilled'
      ? Array.isArray(schedulesRes.value)
        ? schedulesRes.value
        : Array.isArray((schedulesRes.value as { schedules?: unknown })?.schedules)
          ? (schedulesRes.value as { schedules: Array<{ cron: string }> }).schedules
          : null
      : null;

  const snapshot: ScriptSnapshot = {
    scriptName,
    capturedAt: new Date().toISOString(),
    reason,
    observability:
      settingsRes.status === 'fulfilled' && settingsRes.value.observability
        ? (settingsRes.value.observability as Record<string, unknown>)
        : null,
    schedules: rawSchedules ? rawSchedules.map((s) => ({ cron: s.cron })) : null,
    subdomain:
      subdomainRes.status === 'fulfilled' && subdomainRes.value
        ? {
            enabled: Boolean(subdomainRes.value.enabled),
            ...(typeof subdomainRes.value.previews_enabled === 'boolean'
              ? { previews_enabled: subdomainRes.value.previews_enabled }
              : {}),
          }
        : null,
  };

  await env.DRIFTER_CONTROL.put(snapshotKey, JSON.stringify(snapshot));
}

export async function killScript(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN' | 'DRIFTER_CONTROL'>,
  scriptName: string,
  reason: string,
  config: DrifterConfig,
  actionsOverride?: ControlPlaneAction[],
  fetchFn: FetchFn = fetch
): Promise<ActionResult[]> {
  if (config.protectedScripts.has(scriptName)) {
    return [
      {
        scriptName,
        action: 'protected',
        status: 'skipped',
        detail: 'Script is in PROTECTED_SCRIPTS',
      },
    ];
  }

  // WAF is zone-wide and handled explicitly by toggleWafKillSwitch, not per-script killScript
  const rawActions = actionsOverride && actionsOverride.length > 0 ? actionsOverride : config.actions;
  const actions = rawActions.filter((a) => a !== 'waf');

  if (actions.length === 0) {
    return [];
  }

  if (config.dryRun) {
    return actions.map((action) => ({
      scriptName,
      action,
      status: 'dry_run',
      detail: `DRY_RUN=true: would execute ${action} (${reason})`,
    }));
  }

  await captureScriptSnapshot(env, scriptName, reason, fetchFn);

  const encoded = encodeURIComponent(scriptName);
  const results: ActionResult[] = [];

  for (const action of actions) {
    try {
      if (action === 'observability') {
        await cfRest(
          env,
          `/workers/scripts/${encoded}/script-settings`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              observability: {
                enabled: false,
                logs: { enabled: false },
                traces: { enabled: false },
              },
            }),
          },
          fetchFn
        );
        results.push({
          scriptName,
          action,
          status: 'ok',
          detail: 'Disabled Observability logs & traces',
        });
      } else if (action === 'schedules') {
        await cfRest(
          env,
          `/workers/scripts/${encoded}/schedules`,
          {
            method: 'PUT',
            body: JSON.stringify([]),
          },
          fetchFn
        );
        results.push({
          scriptName,
          action,
          status: 'ok',
          detail: 'Cleared Cron Triggers',
        });
      } else if (action === 'subdomain') {
        await cfRest(
          env,
          `/workers/scripts/${encoded}/subdomain`,
          {
            method: 'POST',
            body: JSON.stringify({ enabled: false, previews_enabled: false }),
          },
          fetchFn
        );
        results.push({
          scriptName,
          action,
          status: 'ok',
          detail: 'Disabled workers.dev subdomain',
        });
      } else if (action === 'kv') {
        await env.DRIFTER_CONTROL.put(`${SCRIPT_DISABLED_PREFIX}${scriptName}`, 'true');
        results.push({
          scriptName,
          action,
          status: 'ok',
          detail: `Set KV key ${SCRIPT_DISABLED_PREFIX}${scriptName}=true`,
        });
      }
    } catch (error) {
      results.push({
        scriptName,
        action,
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

export async function killAllObservability(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN' | 'DRIFTER_CONTROL'>,
  reason: string,
  config: DrifterConfig,
  fetchFn: FetchFn = fetch
): Promise<ActionResult[]> {
  const scriptNames = await listWorkerScripts(env, fetchFn);
  const allResults: ActionResult[] = [];

  for (const scriptName of scriptNames) {
    if (config.protectedScripts.has(scriptName)) {
      allResults.push({
        scriptName,
        action: 'protected',
        status: 'skipped',
        detail: 'Script is in PROTECTED_SCRIPTS',
      });
      continue;
    }

    const res = await killScript(env, scriptName, reason, config, ['observability'], fetchFn);
    allResults.push(...res);
  }

  return allResults;
}

export async function restoreScript(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN' | 'DRIFTER_CONTROL'>,
  scriptName: string,
  fetchFn: FetchFn = fetch
): Promise<RestoreResult> {
  const snapshotKey = `${SNAPSHOT_PREFIX}${scriptName}`;
  const rawSnapshot = await env.DRIFTER_CONTROL.get(snapshotKey);

  await env.DRIFTER_CONTROL.delete(`${SCRIPT_DISABLED_PREFIX}${scriptName}`);

  if (!rawSnapshot) {
    return {
      scriptName,
      snapshotFound: false,
      fullyRestored: true,
      results: [
        {
          scriptName,
          action: 'kv',
          status: 'ok',
          detail: `Cleared ${SCRIPT_DISABLED_PREFIX}${scriptName} (no control-plane snapshot found)`,
        },
      ],
    };
  }

  const snapshot = JSON.parse(rawSnapshot) as ScriptSnapshot;
  const encoded = encodeURIComponent(scriptName);
  const results: ActionResult[] = [
    {
      scriptName,
      action: 'kv',
      status: 'ok',
      detail: `Cleared ${SCRIPT_DISABLED_PREFIX}${scriptName}`,
    },
  ];

  let allSucceeded = true;

  if (snapshot.observability !== null) {
    try {
      await cfRest(
        env,
        `/workers/scripts/${encoded}/script-settings`,
        {
          method: 'PATCH',
          body: JSON.stringify({ observability: snapshot.observability }),
        },
        fetchFn
      );
      results.push({
        scriptName,
        action: 'observability',
        status: 'ok',
        detail: 'Restored observability settings from snapshot',
      });
    } catch (error) {
      allSucceeded = false;
      results.push({
        scriptName,
        action: 'observability',
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (snapshot.schedules !== null) {
    try {
      await cfRest(
        env,
        `/workers/scripts/${encoded}/schedules`,
        {
          method: 'PUT',
          body: JSON.stringify(snapshot.schedules),
        },
        fetchFn
      );
      results.push({
        scriptName,
        action: 'schedules',
        status: 'ok',
        detail: `Restored ${snapshot.schedules.length} Cron Trigger(s)`,
      });
    } catch (error) {
      allSucceeded = false;
      results.push({
        scriptName,
        action: 'schedules',
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (snapshot.subdomain !== null) {
    try {
      await cfRest(
        env,
        `/workers/scripts/${encoded}/subdomain`,
        {
          method: 'POST',
          body: JSON.stringify(snapshot.subdomain),
        },
        fetchFn
      );
      results.push({
        scriptName,
        action: 'subdomain',
        status: 'ok',
        detail: `Restored workers.dev subdomain (enabled=${snapshot.subdomain.enabled})`,
      });
    } catch (error) {
      allSucceeded = false;
      results.push({
        scriptName,
        action: 'subdomain',
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (allSucceeded) {
    await env.DRIFTER_CONTROL.delete(snapshotKey);
  }

  return {
    scriptName,
    snapshotFound: true,
    fullyRestored: allSucceeded,
    results,
  };
}

const MUTABLE_WAF_RULE_FIELDS = [
  'action',
  'expression',
  'description',
  'action_parameters',
  'logging',
  'ratelimit',
  'exposed_credential_check',
  'ref',
] as const;

function buildSanitizedWafRulePatch(
  rule: Record<string, unknown>,
  enabled: boolean
): Record<string, unknown> {
  const payload: Record<string, unknown> = { enabled };
  for (const field of MUTABLE_WAF_RULE_FIELDS) {
    if (rule[field] !== undefined) {
      payload[field] = rule[field];
    }
  }
  return payload;
}

export async function toggleWafKillSwitch(
  env: Pick<DrifterEnv, 'CLOUDFLARE_API_TOKEN' | 'DRIFTER_CONTROL'>,
  enable: boolean,
  reason: string,
  config: DrifterConfig,
  fetchFn: FetchFn = fetch
): Promise<ActionResult> {
  if (!config.waf) {
    return {
      scriptName: '*',
      action: 'waf',
      status: 'skipped',
      detail: 'WAF_ZONE_ID / WAF_RULESET_ID / WAF_RULE_ID not configured',
    };
  }

  if (config.dryRun) {
    return {
      scriptName: '*',
      action: 'waf',
      status: 'dry_run',
      detail: `DRY_RUN=true: would set WAF rule ${config.waf.ruleId} enabled=${enable} (${reason})`,
    };
  }

  const { zoneId, rulesetId, ruleId } = config.waf;
  const encodedRuleset = encodeURIComponent(rulesetId);
  const encodedRule = encodeURIComponent(ruleId);

  try {
    const rawExistingSnapshot = await env.DRIFTER_CONTROL.get(WAF_SNAPSHOT_KEY);
    const existingSnapshot = rawExistingSnapshot
      ? (JSON.parse(rawExistingSnapshot) as WafSnapshot)
      : null;

    let targetRule: Record<string, unknown> | null = null;
    try {
      const ruleset = await cfZoneRest<{ rules?: Array<Record<string, unknown>> }>(
        env,
        zoneId,
        `/rulesets/${encodedRuleset}`,
        { method: 'GET' },
        fetchFn
      );
      targetRule =
        ruleset.rules?.find((r) => String(r.id ?? '') === ruleId) ?? null;
    } catch (fetchErr) {
      if (!enable && existingSnapshot?.rule) {
        targetRule = existingSnapshot.rule;
      } else {
        throw fetchErr;
      }
    }

    if (!targetRule) {
      return {
        scriptName: '*',
        action: 'waf',
        status: 'failed',
        detail: `WAF rule ${ruleId} not found in ruleset ${rulesetId}`,
      };
    }

    if (enable) {
      if (!existingSnapshot) {
        const snapshot: WafSnapshot = {
          zoneId,
          rulesetId,
          ruleId,
          capturedAt: new Date().toISOString(),
          reason,
          wasEnabled: Boolean(targetRule.enabled),
          rule: targetRule,
        };
        await env.DRIFTER_CONTROL.put(WAF_SNAPSHOT_KEY, JSON.stringify(snapshot));
      }

      await cfZoneRest(
        env,
        zoneId,
        `/rulesets/${encodedRuleset}/rules/${encodedRule}`,
        {
          method: 'PATCH',
          body: JSON.stringify(buildSanitizedWafRulePatch(targetRule, true)),
        },
        fetchFn
      );

      return {
        scriptName: '*',
        action: 'waf',
        status: 'ok',
        detail: `Enabled WAF Custom Rule ${ruleId} (${reason})`,
      };
    }

    const desiredEnabled = existingSnapshot ? existingSnapshot.wasEnabled : false;
    await cfZoneRest(
      env,
      zoneId,
      `/rulesets/${encodedRuleset}/rules/${encodedRule}`,
      {
        method: 'PATCH',
        body: JSON.stringify(buildSanitizedWafRulePatch(targetRule, desiredEnabled)),
      },
      fetchFn
    );

    if (existingSnapshot) {
      await env.DRIFTER_CONTROL.delete(WAF_SNAPSHOT_KEY);
    }

    return {
      scriptName: '*',
      action: 'waf',
      status: 'ok',
      detail: `Restored WAF Custom Rule ${ruleId} (enabled=${desiredEnabled})`,
    };
  } catch (error) {
    return {
      scriptName: '*',
      action: 'waf',
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
