import { SCRIPT_DISABLED_PREFIX } from './control-plane';

export const GUARD_CACHE_TTL_MS = 30_000;
export const GUARD_CACHE_MAX_ENTRIES = 200;

export interface GuardStatus {
  blocked: boolean;
  reason: 'global' | 'script' | null;
  cached: boolean;
  kvError?: boolean;
}

export interface GuardCacheEntry {
  blocked: boolean;
  reason: 'global' | 'script' | null;
  expiresAt: number;
}

export type GuardCache = Map<string, GuardCacheEntry>;

export function createGuardCache(): GuardCache {
  return new Map<string, GuardCacheEntry>();
}

export async function checkGuardStatus(
  kv: KVNamespace,
  scriptName: string | undefined,
  cache: GuardCache,
  nowMs: number = Date.now()
): Promise<GuardStatus> {
  const normalizedScript = scriptName?.trim() || '';
  const cacheKey = normalizedScript || '__global__';

  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > nowMs) {
    return {
      blocked: hit.blocked,
      reason: hit.reason,
      cached: true,
    };
  }

  try {
    const [globalFlag, scriptFlag] = await Promise.all([
      kv.get('DISABLED'),
      normalizedScript ? kv.get(`${SCRIPT_DISABLED_PREFIX}${normalizedScript}`) : Promise.resolve(null),
    ]);

    const blocked = globalFlag === 'true' || scriptFlag === 'true';
    const reason: 'global' | 'script' | null =
      globalFlag === 'true' ? 'global' : scriptFlag === 'true' ? 'script' : null;

    if (!cache.has(cacheKey) && cache.size >= GUARD_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }

    cache.set(cacheKey, {
      blocked,
      reason,
      expiresAt: nowMs + GUARD_CACHE_TTL_MS,
    });

    return {
      blocked,
      reason,
      cached: false,
    };
  } catch (error) {
    // Fail-open on KV hiccup so transient KV issues do not take down user apps, without poisoning cache
    console.error(
      JSON.stringify({
        level: 'warn',
        message: 'DrifterGuard KV check failed; failing open',
        scriptName: normalizedScript || null,
        error: error instanceof Error ? error.message : String(error),
      })
    );
    return {
      blocked: false,
      reason: null,
      cached: false,
      kvError: true,
    };
  }
}
