import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import {
  fetchUsageReport,
  parseScriptMetrics,
  parseUsageReport,
} from '../src/cloudflare';
import { drifterMiddleware, withDrifterQueue } from '../src/client';
import {
  SCRIPT_DISABLED_PREFIX,
  SNAPSHOT_PREFIX,
  WAF_SNAPSHOT_KEY,
  auditObservability,
  killScript,
  restoreScript,
  toggleWafKillSwitch,
} from '../src/control-plane';
import {
  evaluateDailyUsage,
  evaluateMonthlyUsage,
  evaluateScriptBursts,
  startOfBillingCycle,
} from '../src/evaluator';
import { checkGuardStatus, createGuardCache } from '../src/guard';
import { DrifterGuard, createApp } from '../src/index';
import { estimateMonthlyOverage } from '../src/pricing';
import { TAIL_COOLDOWN_PREFIX, handleTailEvents, recordTailEvents } from '../src/tail';
import { DrifterEnv, ScriptSnapshot, WafSnapshot, parseConfig } from '../src/types';
import { GLOBAL_DISABLED_KEY, STATE_KEY, runWatchdog } from '../src/watchdog';

function createMockKV(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ key: string; value: string }> = [];
  const deletes: string[] = [];
  let getCalls = 0;

  const kv = {
    async get(key: string) {
      getCalls++;
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      writes.push({ key, value });
      store.set(key, value);
    },
    async delete(key: string) {
      deletes.push(key);
      store.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;

  return { kv, store, writes, deletes, getCallsRef: () => getCalls };
}

function makeEnv(overrides: Partial<DrifterEnv> = {}): DrifterEnv {
  const { kv } = createMockKV();
  return {
    DRIFTER_CONTROL: kv,
    CLOUDFLARE_ACCOUNT_ID: 'acc-123',
    CLOUDFLARE_API_TOKEN: 'cf-secret-token',
    DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/test/hook',
    DRIFTER_ADMIN_SECRET: 'admin-super-secret',
    PLAN_TIER: 'paid',
    BILLING_CYCLE_DAY: '1',
    DRY_RUN: 'false',
    DRIFTER_SCRIPT_NAME: 'drifter',
    PROTECTED_SCRIPTS: 'drifter',
    CONTROL_PLANE_ACTIONS: 'observability,schedules,subdomain,kv',
    MAX_MONTHLY_OVERAGE_USD: '10',
    TAIL_ERROR_THRESHOLD: '25',
    ...overrides,
  };
}

test('parseScriptMetrics converts microseconds to milliseconds and aggregates per script', () => {
  const scripts = parseScriptMetrics([
    {
      dimensions: { scriptName: 'crawler' },
      sum: { requests: 1000, errors: 400, subrequests: 2000 },
      quantiles: { cpuTimeP50: 15_000, cpuTimeP99: 45_000 },
    },
    {
      dimensions: { scriptName: 'api' },
      sum: { requests: 5000, errors: 5, subrequests: 100 },
      quantiles: { cpuTimeP50: 2_000, cpuTimeP99: 10_000 },
    },
  ]);

  assert.equal(scripts.length, 2);
  assert.equal(scripts[0].scriptName, 'api');
  assert.equal(scripts[0].cpuTimeP50Ms, 2);
  assert.equal(scripts[0].cpuTimeP99Ms, 10);
  assert.equal(scripts[0].estimatedCpuMs, 10_000);

  assert.equal(scripts[1].scriptName, 'crawler');
  assert.equal(scripts[1].cpuTimeP50Ms, 15);
  assert.equal(scripts[1].cpuTimeP99Ms, 45);
  assert.equal(scripts[1].errorRate, 0.4);
});

test('parseUsageReport classifies KV list as writes, R2 free ops, DO activeTime, and Queues backlog', () => {
  const start = new Date('2026-12-01T00:00:00Z');
  const end = new Date('2026-12-02T00:00:00Z');

  const report = parseUsageReport(
    {
      workers: [
        {
          dimensions: { scriptName: 'api' },
          sum: { requests: 2000, errors: 10, subrequests: 50 },
          quantiles: { cpuTimeP50: 5_000, cpuTimeP99: 12_000 },
        },
      ],
      kv: [
        { dimensions: { actionType: 'read' }, sum: { requests: 100 } },
        { dimensions: { actionType: 'list' }, sum: { requests: 250 } },
        { dimensions: { actionType: 'write' }, sum: { requests: 50 } },
        { dimensions: { actionType: 'delete' }, sum: { requests: 25 } },
      ],
      d1: [{ sum: { rowsRead: 1_000_000, rowsWritten: 500 } }],
      r2: [
        { dimensions: { actionType: 'GetObject' }, sum: { requests: 300 } },
        { dimensions: { actionType: 'PutObject' }, sum: { requests: 40 } },
        { dimensions: { actionType: 'DeleteObject' }, sum: { requests: 900 } },
        { dimensions: { actionType: 'AbortMultipartUpload' }, sum: { requests: 20 } },
      ],
      durableObjects: [{ sum: { requests: 120 } }],
    },
    {
      durableObjectsPeriodic: [
        {
          sum: {
            activeTime: 10_000_000,
            cpuTime: 50_000,
            rowsRead: 400,
            rowsWritten: 80,
          },
        },
      ],
    },
    {
      queues: [{ sum: { billableOperations: 777 } }],
    },
    start,
    end,
    [],
    {
      queuesBacklog: [
        { dimensions: { queueId: 'q-crawl' }, avg: { messages: 1200, bytes: 2_000_000 } },
        { dimensions: { queueId: 'q-email' }, avg: { messages: 50, bytes: 10_000 } },
      ],
    }
  );

  assert.equal(report.kv.reads, 100);
  assert.equal(report.kv.writes, 325);
  assert.equal(report.r2.classB, 300);
  assert.equal(report.r2.classA, 40);
  assert.ok(Math.abs(report.durableObjects.gbSeconds - 1.28) < 1e-6);
  assert.equal(report.durableObjects.rowsWritten, 80);
  assert.equal(report.queues.billableOperations, 777);
  assert.equal(report.queues.backlogMessages, 1250);
  assert.equal(report.queues.backlogBytes, 2_010_000);
  assert.equal(report.queues.topBacklogQueues[0].queueId, 'q-crawl');
});

test('fetchUsageReport isolates optional dataset errors into warnings without failing core report', async () => {
  const env = makeEnv();
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    if (body.query?.includes('GetQueuesUsage')) {
      return new Response(JSON.stringify({ errors: [{ message: 'Queues not enabled' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (body.query?.includes('GetQueuesBacklog')) {
      return new Response(JSON.stringify({ errors: [{ message: 'Backlog unavailable' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (body.query?.includes('GetDoPeriodic')) {
      return new Response(
        JSON.stringify({
          data: { viewer: { accounts: [{ durableObjectsPeriodic: [] }] } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          viewer: {
            accounts: [
              {
                workers: [],
                kv: [],
                d1: [{ sum: { rowsRead: 10, rowsWritten: 2 } }],
                r2: [],
                durableObjects: [],
              },
            ],
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const report = await fetchUsageReport(
    env,
    new Date('2026-12-01T00:00:00Z'),
    new Date('2026-12-02T00:00:00Z'),
    mockFetch
  );

  assert.equal(report.d1.rowsRead, 10);
  assert.equal(report.warnings.length, 2);
  assert.match(report.warnings[0], /Queues metrics unavailable/);
  assert.match(report.warnings[1], /Queues backlog metrics unavailable/);
});

test('evaluator: D1 800k paid rowsRead does NOT breach, Queue backlog & retry loop trigger', () => {
  const config = parseConfig({ PLAN_TIER: 'paid', PROTECTED_SCRIPTS: 'drifter,core-auth' });

  const healthyDaily = parseUsageReport(
    { d1: [{ sum: { rowsRead: 800_000, rowsWritten: 1000 } }] },
    null,
    null,
    new Date('2026-12-01T00:00:00Z'),
    new Date('2026-12-02T00:00:00Z')
  );
  assert.equal(evaluateDailyUsage(healthyDaily, config).length, 0);

  const backlogDaily = parseUsageReport(
    {},
    null,
    null,
    new Date('2026-12-01T00:00:00Z'),
    new Date('2026-12-02T00:00:00Z'),
    [],
    {
      queuesBacklog: [{ dimensions: { queueId: 'q-stuck' }, avg: { messages: 15_000, bytes: 1000 } }],
    }
  );
  const dailyBreaches = evaluateDailyUsage(backlogDaily, config);
  assert.equal(dailyBreaches.length, 1);
  assert.equal(dailyBreaches[0].metric, 'queues.backlogMessages');

  const burstBreaches = evaluateScriptBursts(
    [
      {
        scriptName: 'drifter',
        requests: 999_999,
        errors: 999_999,
        errorRate: 1,
        subrequests: 999_999,
        cpuTimeP50Ms: 50,
        cpuTimeP99Ms: 100,
        estimatedCpuMs: 9_999_999,
      },
      {
        scriptName: 'crawler-worker',
        requests: 2_000,
        errors: 1_200,
        errorRate: 0.6,
        subrequests: 30_000,
        cpuTimeP50Ms: 5,
        cpuTimeP99Ms: 10,
        estimatedCpuMs: 10_000,
      },
    ],
    config
  );

  assert.equal(burstBreaches.length, 2);
  assert.ok(burstBreaches.every((b) => b.scriptName === 'crawler-worker'));
});

test('pricing & evaluator: estimateMonthlyOverage USD and MAX_MONTHLY_OVERAGE_USD thresholds', () => {
  const cycleStart = startOfBillingCycle(new Date('2026-03-15T00:01:00Z'), 15);
  assert.equal(cycleStart.toISOString(), '2026-03-15T00:00:00.000Z');

  // 2M KV writes = 1M overage ($5.00), 20M Workers requests = 10M overage ($3.00) -> $8.00 total
  const report = parseUsageReport(
    {
      workers: [
        {
          dimensions: { scriptName: 'api' },
          sum: { requests: 20_000_000, errors: 0, subrequests: 0 },
          quantiles: { cpuTimeP50: 500, cpuTimeP99: 1000 },
        },
      ],
      kv: [{ dimensions: { actionType: 'write' }, sum: { requests: 2_000_000 } }],
    },
    null,
    null,
    cycleStart,
    new Date('2026-03-20T00:00:00Z')
  );

  const overage = estimateMonthlyOverage(report);
  assert.equal(overage.totalUsd, 8);
  assert.equal(overage.breakdown[0].metric, 'kv.writes');
  assert.equal(overage.breakdown[0].estimatedUsd, 5);

  // With $10 cap -> $8 is >= 80% warning
  const cap10 = parseConfig({ PLAN_TIER: 'paid', MAX_MONTHLY_OVERAGE_USD: '10' });
  const eval10 = evaluateMonthlyUsage(report, cap10);
  assert.ok(eval10.warnings.some((w) => w.metric === 'monthly.overage_usd'));

  // With $5 cap -> $8 is critical breach
  const cap5 = parseConfig({ PLAN_TIER: 'paid', MAX_MONTHLY_OVERAGE_USD: '5' });
  const eval5 = evaluateMonthlyUsage(report, cap5);
  assert.ok(eval5.criticals.some((c) => c.metric === 'monthly.overage_usd'));

  // With $0 cap -> any overage is critical
  const cap0 = parseConfig({ PLAN_TIER: 'paid', MAX_MONTHLY_OVERAGE_USD: '0' });
  const eval0 = evaluateMonthlyUsage(report, cap0);
  assert.ok(eval0.criticals.some((c) => c.metric === 'monthly.overage_usd'));
});

test('control-plane: Cron {schedules: [...]} snapshot & restore, dry-run zero mutations, partial 403', async () => {
  const { kv, store, writes } = createMockKV();
  const dryEnv = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'true' });
  const dryConfig = parseConfig(dryEnv);

  let fetchCalls = 0;
  const dryResults = await killScript(dryEnv, 'crawler', 'retry loop', dryConfig, undefined, async () => {
    fetchCalls++;
    return new Response('{}', { status: 200 });
  });
  assert.equal(fetchCalls, 0);
  assert.equal(writes.length, 0);
  assert.ok(dryResults.every((r) => r.status === 'dry_run'));

  // Live kill where GET /schedules returns Cloudflare's { schedules: [...] } envelope
  const liveEnv = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'false' });
  const liveConfig = parseConfig(liveEnv);
  const restLog: Array<{ method: string; url: string; body?: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : undefined;
    restLog.push({ method, url, body });

    if (method === 'GET' && url.endsWith('/script-settings')) {
      return Response.json({
        success: true,
        result: { observability: { enabled: true, traces: { enabled: true, head_sampling_rate: 1 } } },
      });
    }
    if (method === 'GET' && url.endsWith('/schedules')) {
      return Response.json({
        success: true,
        result: { schedules: [{ cron: '*/10 * * * *', created_on: '2026-01-01T00:00:00Z' }] },
      });
    }
    if (method === 'GET' && url.endsWith('/subdomain')) {
      return Response.json({ success: true, result: { enabled: true, previews_enabled: true } });
    }
    if (method === 'PUT' && url.endsWith('/schedules')) {
      return new Response('Forbidden', { status: 403 });
    }
    return Response.json({ success: true, result: {} });
  };

  const liveResults = await killScript(liveEnv, 'crawler', 'error burst', liveConfig, undefined, mockFetch);
  assert.equal(liveResults.find((r) => r.action === 'observability')?.status, 'ok');
  assert.equal(liveResults.find((r) => r.action === 'schedules')?.status, 'failed');
  assert.equal(liveResults.find((r) => r.action === 'subdomain')?.status, 'ok');
  assert.equal(liveResults.find((r) => r.action === 'kv')?.status, 'ok');

  const savedSnapshot = JSON.parse(store.get(`${SNAPSHOT_PREFIX}crawler`) ?? '{}') as ScriptSnapshot;
  assert.deepEqual(savedSnapshot.schedules, [{ cron: '*/10 * * * *' }]);

  // Restore replays schedules and deletes snapshot
  const restoreRes = await restoreScript(liveEnv, 'crawler', async (input, init) => {
    restLog.push({ method: init?.method ?? 'GET', url: String(input), body: init?.body ? String(init.body) : undefined });
    return Response.json({ success: true, result: {} });
  });
  assert.equal(restoreRes.fullyRestored, true);
  assert.equal(store.has(`${SNAPSHOT_PREFIX}crawler`), false);
  const putSchedules = restLog.find((c) => c.method === 'PUT' && c.url.endsWith('/schedules') && c.body?.includes('*/10 * * * *'));
  assert.ok(putSchedules, 'restore should PUT saved schedules array');
});

test('control-plane: WAF Custom Rule snapshot, full-definition PATCH enable, and restore', async () => {
  const { kv, store } = createMockKV();
  const env = makeEnv({
    DRIFTER_CONTROL: kv,
    DRY_RUN: 'false',
    WAF_ZONE_ID: 'zone-1',
    WAF_RULESET_ID: 'ruleset-1',
    WAF_RULE_ID: 'rule-1',
  });
  const config = parseConfig(env);
  const patches: Array<Record<string, unknown>> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/zones/zone-1/rulesets/ruleset-1')) {
      return Response.json({
        success: true,
        result: {
          rules: [
            {
              id: 'rule-1',
              version: '4',
              last_updated: '2026-12-01T00:00:00Z',
              action: 'block',
              expression: '(http.host eq "api.example.com")',
              description: 'Drifter panic rule',
              action_parameters: { response: { status_code: 503 } },
              enabled: false,
            },
          ],
        },
      });
    }
    if (method === 'PATCH' && url.endsWith('/zones/zone-1/rulesets/ruleset-1/rules/rule-1')) {
      patches.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json({ success: true, result: {} });
    }
    return new Response('Not Found', { status: 404 });
  };

  const enableRes = await toggleWafKillSwitch(env, true, 'daily breach', config, mockFetch);
  assert.equal(enableRes.status, 'ok');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].enabled, true);
  assert.equal(patches[0].action, 'block');
  assert.equal(patches[0].expression, '(http.host eq "api.example.com")');
  assert.deepEqual(patches[0].action_parameters, { response: { status_code: 503 } });
  assert.equal(patches[0].id, undefined);
  assert.equal(patches[0].version, undefined);

  const snap = JSON.parse(store.get(WAF_SNAPSHOT_KEY) ?? '{}') as WafSnapshot;
  assert.equal(snap.wasEnabled, false);

  const disableRes = await toggleWafKillSwitch(env, false, 'manual restore', config, mockFetch);
  assert.equal(disableRes.status, 'ok');
  assert.equal(patches[1].enabled, false);
  assert.equal(store.has(WAF_SNAPSHOT_KEY), false);
});

test('DrifterGuard RPC, 30s cache, fail-open on KV error, and client Hono/Queue helpers', async () => {
  const { kv, store, getCallsRef } = createMockKV({ DISABLED: 'false', 'disabled:script:crawler': 'true' });
  const cache = createGuardCache();

  // First check hits KV (2 gets: DISABLED + disabled:script:crawler)
  const res1 = await checkGuardStatus(kv, 'crawler', cache, 1_000);
  assert.equal(res1.blocked, true);
  assert.equal(res1.reason, 'script');
  assert.equal(res1.cached, false);
  assert.equal(getCallsRef(), 2);

  // Repeat check within 30s uses cache (0 extra KV gets)
  store.delete('disabled:script:crawler');
  const res2 = await checkGuardStatus(kv, 'crawler', cache, 10_000);
  assert.equal(res2.blocked, true);
  assert.equal(res2.cached, true);
  assert.equal(getCallsRef(), 2);

  // After 30s TTL expires, hits KV again and sees unblocked
  const res3 = await checkGuardStatus(kv, 'crawler', cache, 35_000);
  assert.equal(res3.blocked, false);
  assert.equal(res3.cached, false);
  assert.equal(getCallsRef(), 4);

  // Fail-open when KV throws
  const brokenKv = {
    async get() {
      throw new Error('KV timeout');
    },
  } as unknown as KVNamespace;
  const errRes = await checkGuardStatus(brokenKv, 'api', createGuardCache(), 1_000);
  assert.equal(errRes.blocked, false);
  assert.equal(errRes.kvError, true);

  // Client Hono middleware + Queue wrapper
  const app = new Hono<{ Bindings: { DRIFTER: DrifterGuard } }>();
  app.use('*', drifterMiddleware('crawler'));
  app.get('/', (c) => c.text('ok'));

  const blockedBinding = {
    async isBlocked(name?: string) {
      return name === 'crawler';
    },
  } as unknown as DrifterGuard;

  const blockedResp = await app.fetch(new Request('http://localhost/'), { DRIFTER: blockedBinding });
  assert.equal(blockedResp.status, 503);
  assert.equal(blockedResp.headers.get('Retry-After'), '3600');

  let ackedAll = false;
  let handlerCalled = false;
  const wrappedQueue = withDrifterQueue('crawler', async () => {
    handlerCalled = true;
  });
  await wrappedQueue(
    {
      messages: [{ id: '1' }],
      ackAll() {
        ackedAll = true;
      },
    } as unknown as MessageBatch<unknown>,
    { DRIFTER: blockedBinding },
    {} as ExecutionContext
  );
  assert.equal(ackedAll, true);
  assert.equal(handlerCalled, false);
});

test('tail: sliding 60s window detects error storm, skips protected, and respects KV cooldown', async () => {
  const { kv, store } = createMockKV();
  const env = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'false', TAIL_ERROR_THRESHOLD: '3' });
  const config = parseConfig(env);
  const windowMap = new Map<string, number[]>();

  // Protected script ignored even with 5 exceptions
  const protectedHits = recordTailEvents(
    Array.from({ length: 5 }, () => ({
      scriptName: 'drifter',
      outcome: 'exception',
      eventTimestamp: 100_000,
    })),
    100_000,
    config,
    windowMap
  );
  assert.equal(protectedHits.length, 0);

  // 3 bad events on crawler triggers tail kill + sets 5m cooldown
  const restCalls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    restCalls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    if (String(input).includes('discord.com')) return new Response(null, { status: 204 });
    return Response.json({ success: true, result: {} });
  };

  const hits1 = await handleTailEvents(
    [
      { scriptName: 'crawler', outcome: 'exception', eventTimestamp: 100_000 },
      { scriptName: 'crawler', outcome: 'exceededCpu', eventTimestamp: 110_000 },
      { scriptName: 'crawler', outcome: 'exceededMemory', eventTimestamp: 120_000 },
    ],
    env,
    mockFetch,
    120_000,
    windowMap
  );
  assert.equal(hits1.length, 1);
  assert.equal(hits1[0].scriptName, 'crawler');
  assert.ok(store.has(`${TAIL_COOLDOWN_PREFIX}crawler`));
  assert.equal(store.get(`${SCRIPT_DISABLED_PREFIX}crawler`), 'true');

  // Repeat storm while cooldown key exists does not re-trigger REST calls
  const countBefore = restCalls.length;
  const hits2 = await handleTailEvents(
    [{ scriptName: 'crawler', outcome: 'exception', eventTimestamp: 125_000 }],
    env,
    mockFetch,
    125_000,
    windowMap
  );
  assert.equal(hits2.length, 0);
  assert.equal(restCalls.length, countBefore);
});

test('watchdog: dry-run persists lastAuditDate and throttles repeated alerts via 60m cooldown', async () => {
  const { kv, store } = createMockKV();
  const env = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'true' });
  let discordCount = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('discord.com')) {
      discordCount++;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/workers/scripts')) {
      return Response.json({ success: true, result: [{ id: 'crawler' }] });
    }
    if (url.includes('/script-settings')) {
      return Response.json({
        success: true,
        result: { observability: { enabled: true, traces: { enabled: true } } },
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    if (body.query?.includes('GetScriptBurst')) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workers: [
                  {
                    dimensions: { scriptName: 'crawler' },
                    sum: { requests: 100_000, errors: 10, subrequests: 10 },
                    quantiles: { cpuTimeP50: 1000, cpuTimeP99: 2000 },
                  },
                ],
              },
            ],
          },
        },
      });
    }
    return Response.json({
      data: { viewer: { accounts: [{ workers: [], kv: [], d1: [], r2: [], durableObjects: [] }] } },
    });
  };

  // Run 1 at 10:00Z -> fires burst dry-run alert + daily audit alert (2 Discord calls)
  await runWatchdog(env, { now: new Date('2026-12-07T10:00:00Z'), fetchFn: mockFetch });
  assert.equal(discordCount, 2);

  // Run 2 at 10:05Z -> both burst cooldown and lastAuditDate prevent duplicate alerts (0 new Discord calls)
  await runWatchdog(env, { now: new Date('2026-12-07T10:05:00Z'), fetchFn: mockFetch });
  assert.equal(discordCount, 2);

  const savedState = JSON.parse(store.get(STATE_KEY) ?? '{}');
  assert.equal(savedState.lastAuditDate, '2026-12-07');
  assert.ok(savedState.dryRunCooldowns['burst:crawler']);
});

test('auth & /admin UI: login sets HttpOnly cookie, dashboard renders HTML, unauth redirects, logout clears', async () => {
  const { kv } = createMockKV();
  const env = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'true' });
  const mockFetch: typeof fetch = async (input) => {
    if (String(input).includes('/graphql')) {
      return Response.json({
        data: { viewer: { accounts: [{ workers: [], kv: [], d1: [], r2: [], durableObjects: [] }] } },
      });
    }
    return Response.json({ success: true, result: {} });
  };
  const app = createApp(mockFetch);

  // Unauthenticated /admin redirects to /admin/login
  const unauthHtml = await app.fetch(new Request('http://localhost/admin'), env);
  assert.equal(unauthHtml.status, 302);
  assert.equal(unauthHtml.headers.get('Location'), '/admin/login');

  // Wrong password returns 401
  const badLogin = await app.fetch(
    new Request('http://localhost/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'secret=wrong',
    }),
    env
  );
  assert.equal(badLogin.status, 401);

  // Valid login sets HttpOnly cookie and redirects to /admin
  const okLogin = await app.fetch(
    new Request('https://drifter.example.com/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `secret=${encodeURIComponent(env.DRIFTER_ADMIN_SECRET!)}`,
    }),
    env
  );
  assert.equal(okLogin.status, 302);
  const setCookie = okLogin.headers.get('Set-Cookie') ?? '';
  assert.match(setCookie, /drifter_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);

  const cookiePair = setCookie.split(';')[0];

  // /admin renders daisyUI dashboard with Cache-Control: no-store
  const dashRes = await app.fetch(
    new Request('https://drifter.example.com/admin', {
      headers: { Cookie: cookiePair },
    }),
    env
  );
  assert.equal(dashRes.status, 200);
  assert.equal(dashRes.headers.get('Cache-Control'), 'no-store');
  const html = await dashRes.text();
  assert.match(html, /Drifter v2/);
  assert.match(html, /daisyui@5/);

  // Cookie also authorizes JSON API endpoints like /admin/status
  const statusRes = await app.fetch(
    new Request('https://drifter.example.com/admin/status', {
      headers: { Cookie: cookiePair },
    }),
    env
  );
  assert.equal(statusRes.status, 200);

  // Logout clears cookie
  const logoutRes = await app.fetch(
    new Request('https://drifter.example.com/admin/logout', { method: 'POST' }),
    env
  );
  assert.equal(logoutRes.status, 302);
  assert.match(logoutRes.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
});

test('fetchUsageReport retries transient D1 INTERNAL_SERVER_ERROR and degrades persistent partial errors to warnings', async () => {
  const env = makeEnv();
  let coreAttempts = 0;

  const recoverOnRetryFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    if (body.query?.includes('GetCoreUsage')) {
      coreAttempts++;
      if (coreAttempts === 1) {
        return Response.json({
          data: {
            viewer: {
              accounts: [{ workers: [], kv: [], d1: null, r2: [], durableObjects: [] }],
            },
          },
          errors: [
            {
              message: 'Internal server error',
              path: ['GetCoreUsage', 'viewer', 'accounts', '0', 'd1'],
              extensions: { code: 'INTERNAL_SERVER_ERROR' },
            },
          ],
        });
      }
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workers: [],
                kv: [],
                d1: [{ sum: { rowsRead: 42, rowsWritten: 3 } }],
                r2: [],
                durableObjects: [],
              },
            ],
          },
        },
      });
    }
    return Response.json({
      data: { viewer: { accounts: [{}] } },
    });
  };

  const recovered = await fetchUsageReport(
    env,
    new Date('2026-12-28T00:00:00Z'),
    new Date('2026-12-29T00:00:00Z'),
    recoverOnRetryFetch
  );
  assert.equal(coreAttempts, 2);
  assert.equal(recovered.d1.rowsRead, 42);
  assert.equal(recovered.warnings.length, 0);

  // Now simulate persistent D1 INTERNAL_SERVER_ERROR while workers & kv succeed
  const persistentPartialFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
    if (body.query?.includes('GetCoreUsage')) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workers: [
                  {
                    dimensions: { scriptName: 'api' },
                    sum: { requests: 500, errors: 0, subrequests: 10 },
                    quantiles: { cpuTimeP50: 1000, cpuTimeP99: 2000 },
                  },
                ],
                kv: [{ dimensions: { actionType: 'read' }, sum: { requests: 25 } }],
                d1: null,
                r2: [],
                durableObjects: [],
              },
            ],
          },
        },
        errors: [
          {
            message: 'Internal server error',
            path: ['GetCoreUsage', 'viewer', 'accounts', '0', 'd1'],
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
          },
        ],
      });
    }
    return Response.json({
      data: { viewer: { accounts: [{}] } },
    });
  };

  const degraded = await fetchUsageReport(
    env,
    new Date('2026-12-28T00:00:00Z'),
    new Date('2026-12-29T00:00:00Z'),
    persistentPartialFetch
  );
  assert.equal(degraded.workers.requests, 500);
  assert.equal(degraded.kv.reads, 25);
  assert.equal(degraded.d1.rowsRead, 0);
  assert.equal(degraded.warnings.length, 1);
  assert.match(degraded.warnings[0], /Partial GraphQL field error/);
});

test('watchdog alerts immediately on 401 auth error, but waits for 3 consecutive transient 503 failures', async () => {
  // 1) 401 alerts immediately on failure #1
  const { kv: kv401 } = createMockKV();
  const env401 = makeEnv({ DRIFTER_CONTROL: kv401 });
  let alerts401 = 0;
  await runWatchdog(env401, {
    now: new Date('2026-12-29T13:00:00Z'),
    fetchFn: async (input) => {
      if (String(input).includes('discord.com')) {
        alerts401++;
        return new Response(null, { status: 204 });
      }
      return new Response('Unauthorized', { status: 401 });
    },
  });
  assert.equal(alerts401, 1);

  // 2) Transient 503 suppresses Discord alert on runs 1 & 2, alerts on run 3, resets on recovery
  const { kv, store } = createMockKV();
  const env = makeEnv({ DRIFTER_CONTROL: kv, DRY_RUN: 'true' });
  const discordMessages: string[] = [];
  let shouldFail503 = true;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('discord.com')) {
      discordMessages.push(url);
      return new Response(null, { status: 204 });
    }
    if (shouldFail503) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (url.endsWith('/workers/scripts')) {
      return Response.json({ success: true, result: [] });
    }
    return Response.json({
      data: { viewer: { accounts: [{ workers: [], kv: [], d1: [], r2: [], durableObjects: [] }] } },
    });
  };

  await runWatchdog(env, { now: new Date('2026-12-29T13:00:00Z'), fetchFn: mockFetch });
  assert.equal(discordMessages.length, 0);
  await runWatchdog(env, { now: new Date('2026-12-29T13:05:00Z'), fetchFn: mockFetch });
  assert.equal(discordMessages.length, 0);
  await runWatchdog(env, { now: new Date('2026-12-29T13:10:00Z'), fetchFn: mockFetch });
  assert.equal(discordMessages.length, 1);
  assert.equal(JSON.parse(store.get(STATE_KEY) ?? '{}').consecutiveFailures, 3);

  // Recovery resets consecutiveFailures to 0
  shouldFail503 = false;
  const okSummary = await runWatchdog(env, { now: new Date('2026-12-29T13:15:00Z'), fetchFn: mockFetch });
  assert.equal(okSummary.status, 'ok');
  assert.equal(JSON.parse(store.get(STATE_KEY) ?? '{}').consecutiveFailures, 0);
});
