import {
  CORE_USAGE_QUERY,
  DO_PERIODIC_QUERY,
  QUEUES_BACKLOG_QUERY,
  QUEUES_QUERY,
  SCRIPT_BURST_QUERY,
} from './queries';
import { DrifterEnv, QueueBacklogMetric, ScriptMetrics, UsageReport } from './types';

export type FetchFn = typeof fetch;

const R2_CLASS_B_ACTIONS = new Set([
  'GetObject',
  'HeadObject',
  'HeadBucket',
  'UsageSummary',
]);

const R2_FREE_ACTIONS = new Set([
  'DeleteObject',
  'AbortMultipartUpload',
]);

interface WorkerGroupRow {
  dimensions?: { scriptName?: string | null };
  sum?: { requests?: number; errors?: number; subrequests?: number };
  quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number };
}

export interface CoreGraphQLData {
  workers?: WorkerGroupRow[];
  kv?: Array<{ dimensions?: { actionType?: string }; sum?: { requests?: number } }>;
  d1?: Array<{ sum?: { rowsRead?: number; rowsWritten?: number } }>;
  r2?: Array<{ dimensions?: { actionType?: string }; sum?: { requests?: number } }>;
  durableObjects?: Array<{ sum?: { requests?: number } }>;
}

export interface DoPeriodicGraphQLData {
  durableObjectsPeriodic?: Array<{
    sum?: {
      activeTime?: number;
      cpuTime?: number;
      rowsRead?: number;
      rowsWritten?: number;
    };
  }>;
}

export interface QueuesGraphQLData {
  queues?: Array<{
    sum?: {
      billableOperations?: number;
    };
  }>;
}

export interface QueuesBacklogGraphQLData {
  queuesBacklog?: Array<{
    dimensions?: {
      queueId?: string | null;
      queueID?: string | null;
    };
    avg?: {
      messages?: number;
      bytes?: number;
    };
  }>;
}

export function parseScriptMetrics(workerGroups: WorkerGroupRow[] = []): ScriptMetrics[] {
  const byScript = new Map<
    string,
    {
      requests: number;
      errors: number;
      subrequests: number;
      weightedP50Us: number;
      maxP99Us: number;
    }
  >();

  for (const row of workerGroups) {
    const scriptName = row.dimensions?.scriptName?.trim() || 'unknown';
    const requests = row.sum?.requests ?? 0;
    const errors = row.sum?.errors ?? 0;
    const subrequests = row.sum?.subrequests ?? 0;
    const p50Us = row.quantiles?.cpuTimeP50 ?? 0;
    const p99Us = row.quantiles?.cpuTimeP99 ?? 0;

    const current = byScript.get(scriptName) ?? {
      requests: 0,
      errors: 0,
      subrequests: 0,
      weightedP50Us: 0,
      maxP99Us: 0,
    };

    current.requests += requests;
    current.errors += errors;
    current.subrequests += subrequests;
    current.weightedP50Us += p50Us * Math.max(requests, 1);
    current.maxP99Us = Math.max(current.maxP99Us, p99Us);

    byScript.set(scriptName, current);
  }

  const results: ScriptMetrics[] = [];
  for (const [scriptName, agg] of byScript.entries()) {
    const weightDivisor = Math.max(agg.requests, 1);
    const cpuTimeP50Ms = agg.weightedP50Us / weightDivisor / 1_000;
    const cpuTimeP99Ms = agg.maxP99Us / 1_000;
    const estimatedCpuMs = Math.round(agg.requests * cpuTimeP50Ms);
    const errorRate = agg.requests > 0 ? agg.errors / agg.requests : 0;

    results.push({
      scriptName,
      requests: agg.requests,
      errors: agg.errors,
      errorRate,
      subrequests: agg.subrequests,
      cpuTimeP50Ms,
      cpuTimeP99Ms,
      estimatedCpuMs,
    });
  }

  results.sort((a, b) => b.requests - a.requests);
  return results;
}

export function parseUsageReport(
  coreData: CoreGraphQLData,
  doPeriodicData: DoPeriodicGraphQLData | null,
  queuesData: QueuesGraphQLData | null,
  startDate: Date,
  endDate: Date,
  warnings: string[] = [],
  queuesBacklogData: QueuesBacklogGraphQLData | null = null
): UsageReport {
  const scripts = parseScriptMetrics(coreData.workers ?? []);

  let totalRequests = 0;
  let totalErrors = 0;
  let totalSubrequests = 0;
  let totalEstimatedCpuMs = 0;
  let weightedP50Ms = 0;
  let maxP99Ms = 0;

  for (const script of scripts) {
    totalRequests += script.requests;
    totalErrors += script.errors;
    totalSubrequests += script.subrequests;
    totalEstimatedCpuMs += script.estimatedCpuMs;
    weightedP50Ms += script.cpuTimeP50Ms * script.requests;
    maxP99Ms = Math.max(maxP99Ms, script.cpuTimeP99Ms);
  }

  const cpuTimeP50Ms = totalRequests > 0 ? weightedP50Ms / totalRequests : 0;

  // KV breakdown: list is billed at $5.00/M (1M/mo included), same tier as write/delete
  let kvReads = 0;
  let kvWrites = 0;
  for (const group of coreData.kv ?? []) {
    const actionType = group.dimensions?.actionType ?? '';
    const count = group.sum?.requests ?? 0;
    if (actionType === 'read') {
      kvReads += count;
    } else if (actionType === 'write' || actionType === 'delete' || actionType === 'list') {
      kvWrites += count;
    }
  }

  const d1Sum = coreData.d1?.[0]?.sum;
  const d1RowsRead = d1Sum?.rowsRead ?? 0;
  const d1RowsWritten = d1Sum?.rowsWritten ?? 0;

  // R2 breakdown: Class B reads vs free deletes/aborts vs Class A mutations/lists
  let r2ClassA = 0;
  let r2ClassB = 0;
  for (const group of coreData.r2 ?? []) {
    const action = group.dimensions?.actionType ?? '';
    const count = group.sum?.requests ?? 0;
    if (R2_CLASS_B_ACTIONS.has(action)) {
      r2ClassB += count;
    } else if (!R2_FREE_ACTIONS.has(action)) {
      r2ClassA += count;
    }
  }

  const doRequests = coreData.durableObjects?.[0]?.sum?.requests ?? 0;
  const doPeriodicSum = doPeriodicData?.durableObjectsPeriodic?.[0]?.sum;
  const doActiveTimeUs = doPeriodicSum?.activeTime ?? 0;
  // Durable Objects allocate 128 MB (0.128 GB) per instance; activeTime is in microseconds
  const doGbSeconds = (doActiveTimeUs / 1_000_000) * 0.128;
  const doRowsRead = doPeriodicSum?.rowsRead ?? 0;
  const doRowsWritten = doPeriodicSum?.rowsWritten ?? 0;

  const queuesBillableOperations = queuesData?.queues?.[0]?.sum?.billableOperations ?? 0;

  // Queues backlog aggregated by queueId
  const backlogMap = new Map<string, QueueBacklogMetric>();
  for (const row of queuesBacklogData?.queuesBacklog ?? []) {
    const queueId = (row.dimensions?.queueId ?? row.dimensions?.queueID)?.trim() || 'unknown';
    const avgMessages = Math.round(row.avg?.messages ?? 0);
    const avgBytes = Math.round(row.avg?.bytes ?? 0);
    const existing = backlogMap.get(queueId);
    if (!existing) {
      backlogMap.set(queueId, { queueId, avgMessages, avgBytes });
    } else {
      existing.avgMessages = Math.max(existing.avgMessages, avgMessages);
      existing.avgBytes = Math.max(existing.avgBytes, avgBytes);
    }
  }

  const topBacklogQueues = Array.from(backlogMap.values())
    .sort((a, b) => b.avgMessages - a.avgMessages)
    .slice(0, 5);
  const backlogMessages = Array.from(backlogMap.values()).reduce(
    (sum, q) => sum + q.avgMessages,
    0
  );
  const backlogBytes = Array.from(backlogMap.values()).reduce(
    (sum, q) => sum + q.avgBytes,
    0
  );

  return {
    workers: {
      requests: totalRequests,
      errors: totalErrors,
      subrequests: totalSubrequests,
      cpuTimeP50Ms,
      cpuTimeP99Ms: maxP99Ms,
      estimatedCpuMs: totalEstimatedCpuMs,
      topScripts: scripts.slice(0, 10),
    },
    kv: {
      reads: kvReads,
      writes: kvWrites,
    },
    d1: {
      rowsRead: d1RowsRead,
      rowsWritten: d1RowsWritten,
    },
    r2: {
      classA: r2ClassA,
      classB: r2ClassB,
    },
    durableObjects: {
      requests: doRequests,
      gbSeconds: doGbSeconds,
      rowsRead: doRowsRead,
      rowsWritten: doRowsWritten,
    },
    queues: {
      billableOperations: queuesBillableOperations,
      backlogMessages,
      backlogBytes,
      topBacklogQueues,
    },
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString(),
    warnings,
  };
}

interface GraphQLErrorItem {
  message?: string;
  path?: Array<string | number> | null;
  extensions?: {
    code?: string;
    [key: string]: unknown;
  };
}

interface RunGraphQLOptions {
  allowPartialData?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isTransientGraphQLErrors(errors: GraphQLErrorItem[]): boolean {
  return (
    errors.length > 0 &&
    errors.every(
      (err) =>
        err.extensions?.code === 'INTERNAL_SERVER_ERROR' ||
        /internal server error|timeout|temporarily unavailable|rate limit/i.test(err.message ?? '')
    )
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runGraphQLQuery<T>(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  query: string,
  startDate: Date,
  endDate: Date,
  fetchFn: FetchFn = fetch,
  options: RunGraphQLOptions = {}
): Promise<{ data: T; partialWarnings: string[] }> {
  const maxRetries = options.maxRetries ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 250;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let response: Response;
    try {
      response = await fetchFn('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
        },
        body: JSON.stringify({
          query,
          variables: {
            accountTag: env.CLOUDFLARE_ACCOUNT_ID,
            start: startDate.toISOString(),
            end: endDate.toISOString(),
          },
        }),
      });
    } catch (networkErr) {
      if (attempt < maxRetries) {
        await sleep(retryDelayMs);
        continue;
      }
      throw networkErr;
    }

    if (!response.ok) {
      const errorBody = await response.text();
      if (attempt < maxRetries && isTransientHttpStatus(response.status)) {
        await sleep(retryDelayMs);
        continue;
      }
      throw new Error(`Cloudflare GraphQL HTTP ${response.status}: ${errorBody}`);
    }

    const result = (await response.json()) as {
      errors?: GraphQLErrorItem[] | null;
      data?: { viewer?: { accounts?: T[] } } | null;
    };

    const errors = Array.isArray(result.errors) ? result.errors : [];
    const accountData = result.data?.viewer?.accounts?.[0];

    if (errors.length > 0) {
      if (attempt < maxRetries && isTransientGraphQLErrors(errors)) {
        await sleep(retryDelayMs);
        continue;
      }

      const hasUsablePartialFields =
        options.allowPartialData === true &&
        accountData !== undefined &&
        accountData !== null &&
        Object.values(accountData as Record<string, unknown>).some(
          (val) => val !== null && val !== undefined
        );

      if (hasUsablePartialFields) {
        const partialWarnings = errors.map((err) => {
          const fieldPath = Array.isArray(err.path) ? err.path.join('.') : 'graphql';
          return `Partial GraphQL field error (${fieldPath}): ${err.message ?? 'Unknown error'}`;
        });
        return { data: accountData as T, partialWarnings };
      }

      throw new Error(`Cloudflare GraphQL Error: ${JSON.stringify(errors)}`);
    }

    if (!accountData) {
      throw new Error('No account data found. Check CLOUDFLARE_ACCOUNT_ID and API Token permissions.');
    }

    return { data: accountData, partialWarnings: [] };
  }

  throw new Error('Cloudflare GraphQL query exhausted retries.');
}

export async function fetchUsageReport(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  startDate: Date,
  endDate: Date,
  fetchFn: FetchFn = fetch
): Promise<UsageReport> {
  const warnings: string[] = [];

  const [coreResult, doResult, queuesResult, backlogResult] = await Promise.allSettled([
    runGraphQLQuery<CoreGraphQLData>(env, CORE_USAGE_QUERY, startDate, endDate, fetchFn, {
      allowPartialData: true,
    }),
    runGraphQLQuery<DoPeriodicGraphQLData>(env, DO_PERIODIC_QUERY, startDate, endDate, fetchFn),
    runGraphQLQuery<QueuesGraphQLData>(env, QUEUES_QUERY, startDate, endDate, fetchFn),
    runGraphQLQuery<QueuesBacklogGraphQLData>(
      env,
      QUEUES_BACKLOG_QUERY,
      startDate,
      endDate,
      fetchFn
    ),
  ]);

  if (coreResult.status === 'rejected') {
    throw coreResult.reason;
  }

  warnings.push(...coreResult.value.partialWarnings);

  let doPeriodicData: DoPeriodicGraphQLData | null = null;
  if (doResult.status === 'fulfilled') {
    doPeriodicData = doResult.value.data;
  } else {
    warnings.push(`DO periodic metrics unavailable: ${String(doResult.reason)}`);
  }

  let queuesData: QueuesGraphQLData | null = null;
  if (queuesResult.status === 'fulfilled') {
    queuesData = queuesResult.value.data;
  } else {
    warnings.push(`Queues metrics unavailable: ${String(queuesResult.reason)}`);
  }

  let queuesBacklogData: QueuesBacklogGraphQLData | null = null;
  if (backlogResult.status === 'fulfilled') {
    queuesBacklogData = backlogResult.value.data;
  } else {
    warnings.push(`Queues backlog metrics unavailable: ${String(backlogResult.reason)}`);
  }

  return parseUsageReport(
    coreResult.value.data,
    doPeriodicData,
    queuesData,
    startDate,
    endDate,
    warnings,
    queuesBacklogData
  );
}

export async function fetchScriptBurst(
  env: Pick<DrifterEnv, 'CLOUDFLARE_ACCOUNT_ID' | 'CLOUDFLARE_API_TOKEN'>,
  minutes: number = 15,
  fetchFn: FetchFn = fetch,
  now: Date = new Date()
): Promise<ScriptMetrics[]> {
  const endDate = now;
  const startDate = new Date(endDate.getTime() - minutes * 60 * 1000);
  const { data } = await runGraphQLQuery<Pick<CoreGraphQLData, 'workers'>>(
    env,
    SCRIPT_BURST_QUERY,
    startDate,
    endDate,
    fetchFn
  );
  return parseScriptMetrics(data.workers ?? []);
}
