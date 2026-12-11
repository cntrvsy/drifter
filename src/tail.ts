import { FetchFn } from './cloudflare';
import { killScript } from './control-plane';
import { sendEmergencyAlert } from './discord';
import { startOfBillingCycle } from './evaluator';
import { Breach, DrifterConfig, DrifterEnv, parseConfig } from './types';
import { STATE_KEY, loadWatchdogState } from './watchdog';

export const TAIL_WINDOW_MS = 60_000;
export const TAIL_COOLDOWN_TTL_SECONDS = 300;
export const TAIL_COOLDOWN_PREFIX = 'tail:cooldown:';
const TAIL_MAX_TRACKED_SCRIPTS = 200;

const BAD_TAIL_OUTCOMES = new Set(['exception', 'exceededCpu', 'exceededMemory']);

export interface TailThresholdHit {
  scriptName: string;
  count: number;
}

export type TailWindowMap = Map<string, number[]>;

const isolateTailWindow: TailWindowMap = new Map();

export function recordTailEvents(
  events: ReadonlyArray<Pick<TraceItem, 'scriptName' | 'outcome' | 'eventTimestamp'>>,
  nowMs: number,
  config: DrifterConfig,
  windowMap: TailWindowMap = isolateTailWindow
): TailThresholdHit[] {
  const cutoff = nowMs - TAIL_WINDOW_MS;
  const touchedScripts = new Set<string>();

  for (const event of events) {
    const scriptName = event.scriptName?.trim() || '';
    if (!scriptName || config.protectedScripts.has(scriptName)) {
      continue;
    }
    if (!BAD_TAIL_OUTCOMES.has(event.outcome)) {
      continue;
    }

    const ts =
      typeof event.eventTimestamp === 'number' && Number.isFinite(event.eventTimestamp)
        ? event.eventTimestamp
        : nowMs;
    if (ts < cutoff) continue;

    if (!windowMap.has(scriptName) && windowMap.size >= TAIL_MAX_TRACKED_SCRIPTS) {
      const oldest = windowMap.keys().next().value;
      if (oldest !== undefined) {
        windowMap.delete(oldest);
      }
    }

    const timestamps = windowMap.get(scriptName) ?? [];
    timestamps.push(ts);
    windowMap.set(scriptName, timestamps);
    touchedScripts.add(scriptName);
  }

  const hits: TailThresholdHit[] = [];
  for (const scriptName of touchedScripts) {
    const pruned = (windowMap.get(scriptName) ?? []).filter((ts) => ts >= cutoff);
    if (pruned.length === 0) {
      windowMap.delete(scriptName);
      continue;
    }
    windowMap.set(scriptName, pruned);
    if (pruned.length >= config.tailErrorThreshold) {
      hits.push({ scriptName, count: pruned.length });
    }
  }

  return hits;
}

export async function handleTailEvents(
  events: ReadonlyArray<Pick<TraceItem, 'scriptName' | 'outcome' | 'eventTimestamp'>>,
  env: DrifterEnv,
  fetchFn: FetchFn = fetch,
  nowMs: number = Date.now(),
  windowMap: TailWindowMap = isolateTailWindow
): Promise<TailThresholdHit[]> {
  const config = parseConfig(env);
  const hits = recordTailEvents(events, nowMs, config, windowMap);
  if (hits.length === 0) {
    return [];
  }

  const actedHits: TailThresholdHit[] = [];
  const cycleKey = startOfBillingCycle(new Date(nowMs), config.billingCycleDay)
    .toISOString()
    .slice(0, 10);

  for (const hit of hits) {
    const cooldownKey = `${TAIL_COOLDOWN_PREFIX}${hit.scriptName}`;
    const inCooldown = (await env.DRIFTER_CONTROL.get(cooldownKey)) !== null;
    if (inCooldown) {
      continue;
    }

    // Set 5-min cooldown in KV (even in dry-run) to prevent Discord alert spam
    await env.DRIFTER_CONTROL.put(cooldownKey, new Date(nowMs).toISOString(), {
      expirationTtl: TAIL_COOLDOWN_TTL_SECONDS,
    });

    const reason = `Real-time tail detected ${hit.count} failures (exception/CPU/memory) in 60s`;
    const actions = await killScript(env, hit.scriptName, reason, config, undefined, fetchFn);

    if (!config.dryRun) {
      const state = await loadWatchdogState(env.DRIFTER_CONTROL, cycleKey);
      if (!state.trippedScripts.includes(hit.scriptName)) {
        state.trippedScripts.push(hit.scriptName);
        state.lastStateWriteAt = new Date(nowMs).toISOString();
        await env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
      }
    }

    const breach: Breach = {
      scope: 'script',
      severity: 'critical',
      metric: 'tail.error_storm',
      actual: hit.count,
      limit: config.tailErrorThreshold,
      scriptName: hit.scriptName,
      message: `${hit.scriptName}: ${hit.count} tail errors (exception/exceededCpu/exceededMemory) in 60s`,
    };

    try {
      await sendEmergencyAlert(
        env.DISCORD_WEBHOOK_URL,
        `Real-Time Tail Kill: ${hit.scriptName}`,
        [breach],
        actions,
        undefined,
        config.dryRun,
        fetchFn
      );
    } catch (discordErr) {
      console.error(
        JSON.stringify({
          level: 'warn',
          message: 'Discord alert failed in tail handler',
          scriptName: hit.scriptName,
          error: discordErr instanceof Error ? discordErr.message : String(discordErr),
        })
      );
    }

    actedHits.push(hit);
  }

  return actedHits;
}
