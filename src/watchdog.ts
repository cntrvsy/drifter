import { FetchFn, fetchScriptBurst, fetchUsageReport } from './cloudflare';
import {
  auditObservability,
  killAllObservability,
  killScript,
  toggleWafKillSwitch,
} from './control-plane';
import {
  sendEmergencyAlert,
  sendSoftWarning,
  sendUsageReport,
  sendWatchdogFailureAlert,
} from './discord';
import {
  evaluateDailyUsage,
  evaluateMonthlyUsage,
  evaluateScriptBursts,
  startOfBillingCycle,
} from './evaluator';
import {
  ActionResult,
  Breach,
  DrifterConfig,
  DrifterEnv,
  ObservabilityAuditFinding,
  UsageReport,
  WatchdogState,
  parseConfig,
} from './types';

export const STATE_KEY = 'drifter:state';
export const GLOBAL_DISABLED_KEY = 'DISABLED';
export const DRY_RUN_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes
export const TRANSIENT_FAILURE_ALERT_THRESHOLD = 3; // 3 consecutive 5-min runs (15m)

function isImmediateAlertError(errorMessage: string): boolean {
  return /HTTP (401|403)\b|No account data found|not configured|permission/i.test(errorMessage);
}

export interface WatchdogRunOptions {
  dryRunOverride?: boolean;
  forceMtd?: boolean;
  forceAudit?: boolean;
  now?: Date;
  fetchFn?: FetchFn;
}

export interface WatchdogRunSummary {
  status: 'ok' | 'error';
  dryRun: boolean;
  cycleKey: string;
  burstBreaches: Breach[];
  dailyBreaches: Breach[];
  monthlyWarnings: Breach[];
  monthlyCriticals: Breach[];
  actionsTaken: ActionResult[];
  auditFindings: ObservabilityAuditFinding[];
  dailyReport?: UsageReport;
  error?: string;
}

function defaultState(cycleKey: string): WatchdogState {
  return {
    lastRunAt: null,
    lastStatus: 'ok',
    lastError: null,
    lastErrorAlertAt: null,
    lastStateWriteAt: null,
    lastAuditDate: null,
    billingCycleKey: cycleKey,
    warnedMtdKeys: [],
    trippedScripts: [],
    dryRunCooldowns: {},
    wafEnabled: false,
    consecutiveFailures: 0,
  };
}

function isOnDryRunCooldown(state: WatchdogState, key: string, nowMs: number): boolean {
  const prevIso = state.dryRunCooldowns[key];
  if (!prevIso) return false;
  const prevMs = Date.parse(prevIso);
  if (!Number.isFinite(prevMs)) return false;
  return nowMs - prevMs < DRY_RUN_COOLDOWN_MS;
}

export async function loadWatchdogState(
  kv: KVNamespace,
  cycleKey: string
): Promise<WatchdogState> {
  const raw = await kv.get(STATE_KEY);
  if (!raw) return defaultState(cycleKey);

  try {
    const parsed = JSON.parse(raw) as Partial<WatchdogState>;
    const sameCycle = parsed.billingCycleKey === cycleKey;
    const rawCooldowns =
      parsed.dryRunCooldowns && typeof parsed.dryRunCooldowns === 'object'
        ? parsed.dryRunCooldowns
        : {};
    const dryRunCooldowns: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawCooldowns)) {
      if (typeof v === 'string') {
        dryRunCooldowns[k] = v;
      }
    }

    return {
      lastRunAt: parsed.lastRunAt ?? null,
      lastStatus: parsed.lastStatus === 'error' ? 'error' : 'ok',
      lastError: parsed.lastError ?? null,
      lastErrorAlertAt: parsed.lastErrorAlertAt ?? null,
      lastStateWriteAt: parsed.lastStateWriteAt ?? null,
      lastAuditDate: parsed.lastAuditDate ?? null,
      billingCycleKey: cycleKey,
      warnedMtdKeys: sameCycle && Array.isArray(parsed.warnedMtdKeys) ? parsed.warnedMtdKeys : [],
      trippedScripts: Array.isArray(parsed.trippedScripts) ? parsed.trippedScripts : [],
      dryRunCooldowns,
      wafEnabled: Boolean(parsed.wafEnabled),
      consecutiveFailures:
        typeof parsed.consecutiveFailures === 'number' && parsed.consecutiveFailures >= 0
          ? Math.trunc(parsed.consecutiveFailures)
          : 0,
    };
  } catch {
    return defaultState(cycleKey);
  }
}

export async function runWatchdog(
  env: DrifterEnv,
  options: WatchdogRunOptions = {}
): Promise<WatchdogRunSummary> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const fetchFn = options.fetchFn ?? fetch;
  const baseConfig = parseConfig(env);
  const config: DrifterConfig =
    typeof options.dryRunOverride === 'boolean'
      ? { ...baseConfig, dryRun: options.dryRunOverride }
      : baseConfig;

  const cycleStart = startOfBillingCycle(now, config.billingCycleDay);
  const cycleKey = cycleStart.toISOString().slice(0, 10);
  const todayUtc = now.toISOString().slice(0, 10);

  const state = await loadWatchdogState(env.DRIFTER_CONTROL, cycleKey);
  let stateChanged = state.billingCycleKey !== cycleKey || state.lastStatus === 'error';

  const summary: WatchdogRunSummary = {
    status: 'ok',
    dryRun: config.dryRun,
    cycleKey,
    burstBreaches: [],
    dailyBreaches: [],
    monthlyWarnings: [],
    monthlyCriticals: [],
    actionsTaken: [],
    auditFindings: [],
  };

  try {
    // 1. 15-minute per-script burst & retry-loop detection
    const burstScripts = await fetchScriptBurst(env, 15, fetchFn, now);
    const burstBreaches = evaluateScriptBursts(burstScripts, config);
    summary.burstBreaches = burstBreaches;

    const breachesByScript = new Map<string, Breach[]>();
    for (const breach of burstBreaches) {
      if (!breach.scriptName) continue;
      const list = breachesByScript.get(breach.scriptName) ?? [];
      list.push(breach);
      breachesByScript.set(breach.scriptName, list);
    }

    for (const [scriptName, scriptBreaches] of breachesByScript.entries()) {
      const alreadyTripped = state.trippedScripts.includes(scriptName);
      if (alreadyTripped && !config.dryRun) {
        continue;
      }

      const cooldownKey = `burst:${scriptName}`;
      if (config.dryRun && isOnDryRunCooldown(state, cooldownKey, nowMs)) {
        continue;
      }

      const reason = scriptBreaches.map((b) => b.message).join('; ');
      const actions = await killScript(env, scriptName, reason, config, undefined, fetchFn);
      summary.actionsTaken.push(...actions);

      if (config.dryRun) {
        state.dryRunCooldowns[cooldownKey] = now.toISOString();
        stateChanged = true;
      } else if (!alreadyTripped) {
        state.trippedScripts.push(scriptName);
        stateChanged = true;
      }

      await sendEmergencyAlert(
        env.DISCORD_WEBHOOK_URL,
        `Script Circuit Breaker: ${scriptName}`,
        scriptBreaches,
        actions,
        undefined,
        config.dryRun,
        fetchFn
      );
    }

    // 2. Rolling 24-hour account usage & Queue backlog check
    const dayStart = new Date(nowMs - 24 * 60 * 60 * 1000);
    const dailyReport = await fetchUsageReport(env, dayStart, now, fetchFn);
    summary.dailyReport = dailyReport;

    const dailyBreaches = evaluateDailyUsage(dailyReport, config);
    summary.dailyBreaches = dailyBreaches;

    if (dailyBreaches.length > 0) {
      const alreadyGlobalDisabled = (await env.DRIFTER_CONTROL.get(GLOBAL_DISABLED_KEY)) === 'true';
      const skipDryRun = config.dryRun && isOnDryRunCooldown(state, 'daily', nowMs);

      if ((!alreadyGlobalDisabled || config.dryRun) && !skipDryRun) {
        const dailyActions: ActionResult[] = [];
        const dailyReason = dailyBreaches.map((b) => b.message).join('; ');

        if (config.actions.includes('kv')) {
          if (config.dryRun) {
            dailyActions.push({
              scriptName: '*',
              action: 'kv',
              status: 'dry_run',
              detail: `DRY_RUN=true: would set global KV key ${GLOBAL_DISABLED_KEY}=true`,
            });
          } else {
            await env.DRIFTER_CONTROL.put(GLOBAL_DISABLED_KEY, 'true');
            dailyActions.push({
              scriptName: '*',
              action: 'kv',
              status: 'ok',
              detail: `Set global KV key ${GLOBAL_DISABLED_KEY}=true`,
            });
          }
        }

        const topTargets = dailyReport.workers.topScripts
          .map((s) => s.scriptName)
          .filter((name) => name !== 'unknown' && !config.protectedScripts.has(name))
          .slice(0, 5);

        for (const target of topTargets) {
          if (state.trippedScripts.includes(target) && !config.dryRun) continue;
          const res = await killScript(env, target, dailyReason, config, undefined, fetchFn);
          dailyActions.push(...res);
          if (!config.dryRun && !state.trippedScripts.includes(target)) {
            state.trippedScripts.push(target);
            stateChanged = true;
          }
        }

        if (config.actions.includes('observability')) {
          const obsRes = await killAllObservability(env, dailyReason, config, fetchFn);
          dailyActions.push(...obsRes);
        }

        if (config.actions.includes('waf')) {
          const wafRes = await toggleWafKillSwitch(env, true, dailyReason, config, fetchFn);
          dailyActions.push(wafRes);
          if (!config.dryRun && wafRes.status === 'ok') {
            state.wafEnabled = true;
            stateChanged = true;
          }
        }

        if (config.dryRun) {
          state.dryRunCooldowns.daily = now.toISOString();
          stateChanged = true;
        }

        summary.actionsTaken.push(...dailyActions);

        await sendEmergencyAlert(
          env.DISCORD_WEBHOOK_URL,
          'Daily Account Usage Limit Exceeded',
          dailyBreaches,
          dailyActions,
          dailyReport,
          config.dryRun,
          fetchFn
        );
      }
    }

    // 3. Billing-cycle MTD check (every 30 minutes or when forced)
    const runMtd = options.forceMtd || now.getUTCMinutes() % 30 < 5;
    if (runMtd) {
      const mtdReport = await fetchUsageReport(env, cycleStart, now, fetchFn);
      const { warnings, criticals } = evaluateMonthlyUsage(mtdReport, config);
      summary.monthlyWarnings = warnings;
      summary.monthlyCriticals = criticals;

      const newWarnings = warnings.filter((w) => {
        if (config.dryRun) {
          return !isOnDryRunCooldown(state, `mtd-warn:${w.metric}`, nowMs);
        }
        return !state.warnedMtdKeys.includes(w.metric);
      });

      if (newWarnings.length > 0) {
        await sendSoftWarning(
          env.DISCORD_WEBHOOK_URL,
          'Monthly Included Allowance >= 80%',
          `Billing cycle starting **${cycleKey}** is approaching included Paid plan limits.`,
          newWarnings.map((w) => w.message),
          fetchFn
        );
        if (config.dryRun) {
          for (const w of newWarnings) {
            state.dryRunCooldowns[`mtd-warn:${w.metric}`] = now.toISOString();
          }
          stateChanged = true;
        } else {
          for (const w of newWarnings) {
            state.warnedMtdKeys.push(w.metric);
          }
          stateChanged = true;
        }
      }

      if (criticals.length > 0) {
        const alreadyGlobalDisabled = (await env.DRIFTER_CONTROL.get(GLOBAL_DISABLED_KEY)) === 'true';
        const skipDryRun = config.dryRun && isOnDryRunCooldown(state, 'mtd-crit', nowMs);

        if ((!alreadyGlobalDisabled || config.dryRun) && !skipDryRun) {
          const mtdActions: ActionResult[] = [];
          const mtdReason = criticals.map((c) => c.message).join('; ');

          if (config.actions.includes('kv')) {
            if (config.dryRun) {
              mtdActions.push({
                scriptName: '*',
                action: 'kv',
                status: 'dry_run',
                detail: `DRY_RUN=true: would set global KV key ${GLOBAL_DISABLED_KEY}=true`,
              });
            } else {
              await env.DRIFTER_CONTROL.put(GLOBAL_DISABLED_KEY, 'true');
              mtdActions.push({
                scriptName: '*',
                action: 'kv',
                status: 'ok',
                detail: `Set global KV key ${GLOBAL_DISABLED_KEY}=true`,
              });
            }
          }

          if (config.actions.includes('observability')) {
            const obsRes = await killAllObservability(env, mtdReason, config, fetchFn);
            mtdActions.push(...obsRes);
          }

          if (config.actions.includes('waf')) {
            const wafRes = await toggleWafKillSwitch(env, true, mtdReason, config, fetchFn);
            mtdActions.push(wafRes);
            if (!config.dryRun && wafRes.status === 'ok') {
              state.wafEnabled = true;
              stateChanged = true;
            }
          }

          if (config.dryRun) {
            state.dryRunCooldowns['mtd-crit'] = now.toISOString();
            stateChanged = true;
          }

          summary.actionsTaken.push(...mtdActions);
          await sendEmergencyAlert(
            env.DISCORD_WEBHOOK_URL,
            'Monthly Allowance / Overage Critical',
            criticals,
            mtdActions,
            mtdReport,
            config.dryRun,
            fetchFn
          );
        }
      }
    }

    // 4. Daily Observability hygiene audit (persist lastAuditDate even in dry-run so it runs once/day)
    if (options.forceAudit || state.lastAuditDate !== todayUtc) {
      try {
        const findings = await auditObservability(env, config, fetchFn);
        summary.auditFindings = findings;
        if (findings.length > 0) {
          await sendSoftWarning(
            env.DISCORD_WEBHOOK_URL,
            'High-Sampling Observability Audit',
            'These Workers have Observability enabled at >= 50% sampling (100% sampling can cause steep ingestion/storage bills during retry loops):',
            findings.map((f) => `\`${f.scriptName}\`: ${f.reason}`),
            fetchFn
          );
        }
        state.lastAuditDate = todayUtc;
        stateChanged = true;
      } catch (auditErr) {
        console.error(
          JSON.stringify({
            level: 'warn',
            message: 'Observability audit skipped',
            error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          })
        );
      }
    }

    state.lastRunAt = now.toISOString();
    state.lastStatus = 'ok';
    state.lastError = null;
    if (state.consecutiveFailures > 0) {
      state.consecutiveFailures = 0;
      stateChanged = true;
    }

    const lastWriteMs = state.lastStateWriteAt ? Date.parse(state.lastStateWriteAt) : 0;
    if (stateChanged || nowMs - lastWriteMs >= 60 * 60 * 1000) {
      state.lastStateWriteAt = now.toISOString();
      await env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
    }

    if (env.HEARTBEAT_URL) {
      try {
        await fetchFn(env.HEARTBEAT_URL, { method: 'GET' });
      } catch (hbErr) {
        console.error(
          JSON.stringify({
            level: 'warn',
            message: 'Heartbeat ping failed',
            error: hbErr instanceof Error ? hbErr.message : String(hbErr),
          })
        );
      }
    }

    return summary;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Drifter watchdog run failed',
        consecutiveFailures: state.consecutiveFailures,
        error: errorMessage,
      })
    );

    const shouldAlert =
      isImmediateAlertError(errorMessage) ||
      state.consecutiveFailures >= TRANSIENT_FAILURE_ALERT_THRESHOLD;
    const lastAlertMs = state.lastErrorAlertAt ? Date.parse(state.lastErrorAlertAt) : 0;
    if (shouldAlert && nowMs - lastAlertMs >= 60 * 60 * 1000) {
      try {
        const alertText =
          state.consecutiveFailures > 1
            ? `[${state.consecutiveFailures} consecutive failures] ${errorMessage}`
            : errorMessage;
        await sendWatchdogFailureAlert(env.DISCORD_WEBHOOK_URL, alertText, fetchFn);
        state.lastErrorAlertAt = now.toISOString();
      } catch (discordErr) {
        console.error(
          JSON.stringify({
            level: 'error',
            message: 'Failed to send watchdog failure alert to Discord',
            error: discordErr instanceof Error ? discordErr.message : String(discordErr),
          })
        );
      }
    }

    state.lastRunAt = now.toISOString();
    state.lastStatus = 'error';
    state.lastError = errorMessage;
    state.lastStateWriteAt = now.toISOString();
    try {
      await env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
    } catch {
      // Avoid masking original error if KV is unreachable
    }

    return {
      ...summary,
      status: 'error',
      error: errorMessage,
    };
  }
}

export async function runWeeklyReport(
  env: DrifterEnv,
  now: Date = new Date(),
  fetchFn: FetchFn = fetch
): Promise<UsageReport> {
  const startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const report = await fetchUsageReport(env, startDate, now, fetchFn);
  await sendUsageReport(
    env.DISCORD_WEBHOOK_URL,
    report,
    { title: '🏮 Drifter v2 - Weekly Cloudflare Report', color: 0x5865f2, showOverage: true },
    fetchFn
  );
  return report;
}
