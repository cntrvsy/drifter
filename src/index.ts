import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  createSessionToken,
  isAuthenticatedRequest,
  requireAdminAuth,
  timingSafeEqualStrings,
} from './auth';
import { FetchFn, fetchUsageReport } from './cloudflare';
import {
  SNAPSHOT_PREFIX,
  WAF_SNAPSHOT_KEY,
  auditObservability,
  killAllObservability,
  killScript,
  restoreScript,
  toggleWafKillSwitch,
} from './control-plane';
import { sendEmergencyAlert, sendSoftWarning, sendUsageReport } from './discord';
import { startOfBillingCycle } from './evaluator';
import { GuardStatus, checkGuardStatus, createGuardCache } from './guard';
import { estimateMonthlyOverage } from './pricing';
import { handleTailEvents } from './tail';
import {
  ActionResult,
  ControlPlaneAction,
  DrifterEnv,
  VALID_CONTROL_PLANE_ACTIONS,
  parseConfig,
} from './types';
import { renderDashboardPage, renderLoginPage } from './ui';
import {
  GLOBAL_DISABLED_KEY,
  STATE_KEY,
  loadWatchdogState,
  runWatchdog,
  runWeeklyReport,
} from './watchdog';

const guardCache = createGuardCache();

export class DrifterGuard extends WorkerEntrypoint<DrifterEnv> {
  async isBlocked(scriptName?: string): Promise<boolean> {
    const res = await checkGuardStatus(this.env.DRIFTER_CONTROL, scriptName, guardCache);
    return res.blocked;
  }

  async status(scriptName?: string): Promise<GuardStatus> {
    return checkGuardStatus(this.env.DRIFTER_CONTROL, scriptName, guardCache);
  }
}

function buildSessionCookie(token: string, requestUrl: string, maxAge: number): string {
  const isHttps = requestUrl.startsWith('https://');
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/admin',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function createApp(fetchFn: FetchFn = fetch) {
  const app = new Hono<{ Bindings: DrifterEnv }>();

  app.get('/', (c) => {
    return c.json({
      status: 'ok',
      service: 'drifter',
      version: '2.0.0',
    });
  });

  app.get('/admin/login', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!c.env.DRIFTER_ADMIN_SECRET?.trim()) {
      return c.html(
        renderLoginPage('DRIFTER_ADMIN_SECRET is not configured on this Worker.'),
        503
      );
    }
    return c.html(renderLoginPage());
  });

  app.post('/admin/login', async (c) => {
    c.header('Cache-Control', 'no-store');
    const secret = c.env.DRIFTER_ADMIN_SECRET?.trim();
    if (!secret) {
      return c.html(
        renderLoginPage('DRIFTER_ADMIN_SECRET is not configured on this Worker.'),
        503
      );
    }

    const body = await c.req.parseBody();
    const provided = typeof body.secret === 'string' ? body.secret : '';
    const valid = provided.length > 0 && (await timingSafeEqualStrings(provided, secret));
    if (!valid) {
      return c.html(renderLoginPage('Invalid admin secret.'), 401);
    }

    const token = await createSessionToken(secret);
    c.header('Set-Cookie', buildSessionCookie(token, c.req.url, SESSION_TTL_SECONDS));
    return c.redirect('/admin', 302);
  });

  app.post('/admin/logout', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Set-Cookie', buildSessionCookie('', c.req.url, 0));
    return c.redirect('/admin/login', 302);
  });

  app.get('/admin', async (c) => {
    c.header('Cache-Control', 'no-store');
    const authStatus = await isAuthenticatedRequest(c);
    if (authStatus === 'unconfigured') {
      return c.html(
        renderLoginPage('DRIFTER_ADMIN_SECRET is not configured on this Worker.'),
        503
      );
    }
    if (authStatus === 'unauthorized') {
      return c.redirect('/admin/login', 302);
    }

    const config = parseConfig(c.env);
    const now = new Date();
    const cycleStart = startOfBillingCycle(now, config.billingCycleDay);
    const cycleKey = cycleStart.toISOString().slice(0, 10);

    const [globalDisabled, state, snapshotList, wafSnapshot] = await Promise.all([
      c.env.DRIFTER_CONTROL.get(GLOBAL_DISABLED_KEY),
      loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey),
      c.env.DRIFTER_CONTROL.list({ prefix: SNAPSHOT_PREFIX }),
      c.env.DRIFTER_CONTROL.get(WAF_SNAPSHOT_KEY),
    ]);

    let mtdReport = null;
    let mtdOverage = null;
    let reportError: string | null = null;
    try {
      mtdReport = await fetchUsageReport(c.env, cycleStart, now, fetchFn);
      mtdOverage = estimateMonthlyOverage(mtdReport);
    } catch (err) {
      reportError = err instanceof Error ? err.message : String(err);
    }

    return c.html(
      renderDashboardPage({
        dryRun: config.dryRun,
        planTier: config.planTier,
        billingCycleDay: config.billingCycleDay,
        maxMonthlyOverageUsd: config.maxMonthlyOverageUsd,
        tailErrorThreshold: config.tailErrorThreshold,
        actions: config.actions,
        protectedScripts: Array.from(config.protectedScripts),
        globalDisabled: globalDisabled === 'true',
        wafConfigured: config.waf !== null,
        wafSnapshotActive: wafSnapshot !== null,
        state,
        activeSnapshots: snapshotList.keys.map((k) => k.name.slice(SNAPSHOT_PREFIX.length)),
        mtdReport,
        mtdOverage,
        reportError,
      })
    );
  });

  app.use('/admin/*', async (c, next) => {
    if (c.req.path === '/admin/login' || c.req.path === '/admin/logout') {
      await next();
      return;
    }
    return requireAdminAuth(c, next);
  });

  app.get('/admin/status', async (c) => {
    const config = parseConfig(c.env);
    const cycleStart = startOfBillingCycle(new Date(), config.billingCycleDay);
    const cycleKey = cycleStart.toISOString().slice(0, 10);

    const [globalDisabled, state, snapshotList, wafSnapshot] = await Promise.all([
      c.env.DRIFTER_CONTROL.get(GLOBAL_DISABLED_KEY),
      loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey),
      c.env.DRIFTER_CONTROL.list({ prefix: SNAPSHOT_PREFIX }),
      c.env.DRIFTER_CONTROL.get(WAF_SNAPSHOT_KEY),
    ]);

    return c.json({
      success: true,
      config: {
        planTier: config.planTier,
        billingCycleDay: config.billingCycleDay,
        dryRun: config.dryRun,
        drifterScriptName: config.drifterScriptName,
        protectedScripts: Array.from(config.protectedScripts),
        actions: config.actions,
        maxMonthlyOverageUsd: config.maxMonthlyOverageUsd,
        tailErrorThreshold: config.tailErrorThreshold,
        wafConfigured: config.waf !== null,
      },
      globalDisabled: globalDisabled === 'true',
      wafSnapshotActive: wafSnapshot !== null,
      state,
      activeSnapshots: snapshotList.keys.map((k) => k.name.slice(SNAPSHOT_PREFIX.length)),
    });
  });

  app.get('/admin/report', async (c) => {
    const config = parseConfig(c.env);
    const now = new Date();
    const scope = c.req.query('scope');

    let startDate: Date;
    let label: string;
    if (scope === 'mtd') {
      startDate = startOfBillingCycle(now, config.billingCycleDay);
      label = `MTD (${startDate.toISOString().slice(0, 10)})`;
    } else {
      const parsedDays = Number.parseInt(c.req.query('days') ?? '1', 10);
      const days = Number.isFinite(parsedDays) ? Math.min(30, Math.max(1, parsedDays)) : 1;
      startDate = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
      label = `${days}d`;
    }

    try {
      const report = await fetchUsageReport(c.env, startDate, now, fetchFn);
      const overageEstimate = estimateMonthlyOverage(report);
      if (c.req.query('notify') === 'true') {
        await sendUsageReport(
          c.env.DISCORD_WEBHOOK_URL,
          report,
          {
            title: `🏮 Drifter v2 - Manual Report (${label})`,
            showOverage: scope === 'mtd' || overageEstimate.totalUsd > 0,
          },
          fetchFn
        );
      }
      return c.json({ success: true, scope: label, report, overageEstimate });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  });

  app.get('/admin/audit', async (c) => {
    const config = parseConfig(c.env);
    try {
      const findings = await auditObservability(c.env, config, fetchFn);
      if (c.req.query('notify') === 'true' && findings.length > 0) {
        await sendSoftWarning(
          c.env.DISCORD_WEBHOOK_URL,
          'Manual Observability Audit',
          'Workers with Observability enabled at >= 50% sampling:',
          findings.map((f) => `\`${f.scriptName}\`: ${f.reason}`),
          fetchFn
        );
      }
      return c.json({ success: true, findings });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  });

  app.post('/admin/run', async (c) => {
    const dryRunParam = c.req.query('dryRun');
    const dryRunOverride =
      dryRunParam === 'true' ? true : dryRunParam === 'false' ? false : undefined;
    const forceMtd = c.req.query('forceMtd') === 'true';
    const forceAudit = c.req.query('forceAudit') === 'true';

    const summary = await runWatchdog(c.env, {
      dryRunOverride,
      forceMtd,
      forceAudit,
      fetchFn,
    });

    return c.json(
      { success: summary.status === 'ok', summary },
      summary.status === 'ok' ? 200 : 500
    );
  });

  app.post('/admin/kill/:scriptName', async (c) => {
    const scriptName = c.req.param('scriptName');
    const baseConfig = parseConfig(c.env);

    let body: { reason?: string; actions?: string[]; dryRun?: boolean } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return c.json({ success: false, error: 'Invalid JSON request body' }, 400);
    }

    const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : baseConfig.dryRun;
    const config = { ...baseConfig, dryRun };

    let actionsOverride: ControlPlaneAction[] | undefined;
    if (Array.isArray(body.actions) && body.actions.length > 0) {
      actionsOverride = body.actions.filter((a): a is ControlPlaneAction =>
        VALID_CONTROL_PLANE_ACTIONS.has(a as ControlPlaneAction)
      );
      if (actionsOverride.length === 0) {
        return c.json({ success: false, error: 'No valid actions provided' }, 400);
      }
    }

    const reason = body.reason?.trim() || 'Manual panic kill via /admin/kill';
    const results = await killScript(c.env, scriptName, reason, config, actionsOverride, fetchFn);

    if (!config.dryRun && results.some((r) => r.status === 'ok')) {
      const cycleKey = startOfBillingCycle(new Date(), config.billingCycleDay)
        .toISOString()
        .slice(0, 10);
      const state = await loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey);
      if (!state.trippedScripts.includes(scriptName)) {
        state.trippedScripts.push(scriptName);
        state.lastStateWriteAt = new Date().toISOString();
        await c.env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
      }
    }

    try {
      await sendEmergencyAlert(
        c.env.DISCORD_WEBHOOK_URL,
        `Manual Kill: ${scriptName}`,
        [
          {
            scope: 'script',
            severity: 'critical',
            metric: 'manual',
            actual: 1,
            limit: 1,
            scriptName,
            message: reason,
          },
        ],
        results,
        undefined,
        config.dryRun,
        fetchFn
      );
    } catch (discordErr) {
      console.error(
        JSON.stringify({
          level: 'warn',
          message: 'Discord alert failed after manual kill',
          error: discordErr instanceof Error ? discordErr.message : String(discordErr),
        })
      );
    }

    return c.json({ success: true, dryRun: config.dryRun, scriptName, results });
  });

  app.post('/admin/kill-observability', async (c) => {
    const baseConfig = parseConfig(c.env);
    let body: { reason?: string; dryRun?: boolean } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return c.json({ success: false, error: 'Invalid JSON request body' }, 400);
    }

    const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : baseConfig.dryRun;
    const config = { ...baseConfig, dryRun };
    const reason =
      body.reason?.trim() || 'Account-wide Observability shutoff via /admin/kill-observability';

    try {
      const results = await killAllObservability(c.env, reason, config, fetchFn);
      try {
        await sendEmergencyAlert(
          c.env.DISCORD_WEBHOOK_URL,
          'Account-Wide Observability Shutoff',
          [
            {
              scope: 'daily',
              severity: 'critical',
              metric: 'manual.observability',
              actual: results.length,
              limit: 0,
              message: reason,
            },
          ],
          results,
          undefined,
          config.dryRun,
          fetchFn
        );
      } catch {
        // Non-fatal if Discord notification fails
      }
      return c.json({ success: true, dryRun: config.dryRun, results });
    } catch (error) {
      return c.json(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  });

  app.post('/admin/waf/enable', async (c) => {
    const config = parseConfig(c.env);
    const dryRunParam = c.req.query('dryRun');
    const effectiveConfig =
      dryRunParam === 'true'
        ? { ...config, dryRun: true }
        : dryRunParam === 'false'
          ? { ...config, dryRun: false }
          : config;

    const result = await toggleWafKillSwitch(
      c.env,
      true,
      'Manual WAF kill switch enabled via /admin/waf/enable',
      effectiveConfig,
      fetchFn
    );

    if (!effectiveConfig.dryRun && result.status === 'ok') {
      const cycleKey = startOfBillingCycle(new Date(), config.billingCycleDay)
        .toISOString()
        .slice(0, 10);
      const state = await loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey);
      state.wafEnabled = true;
      state.lastStateWriteAt = new Date().toISOString();
      await c.env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
    }

    return c.json({ success: result.status !== 'failed', result }, result.status === 'failed' ? 500 : 200);
  });

  app.post('/admin/waf/disable', async (c) => {
    const config = parseConfig(c.env);
    const effectiveConfig = { ...config, dryRun: false };

    const result = await toggleWafKillSwitch(
      c.env,
      false,
      'Manual WAF restore via /admin/waf/disable',
      effectiveConfig,
      fetchFn
    );

    if (result.status === 'ok') {
      const cycleKey = startOfBillingCycle(new Date(), config.billingCycleDay)
        .toISOString()
        .slice(0, 10);
      const state = await loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey);
      state.wafEnabled = false;
      state.lastStateWriteAt = new Date().toISOString();
      await c.env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
    }

    return c.json({ success: result.status !== 'failed', result }, result.status === 'failed' ? 500 : 200);
  });

  app.post('/admin/restore/:scriptName', async (c) => {
    const scriptName = c.req.param('scriptName');
    const config = parseConfig(c.env);
    const restoreResult = await restoreScript(c.env, scriptName, fetchFn);

    const cycleKey = startOfBillingCycle(new Date(), config.billingCycleDay)
      .toISOString()
      .slice(0, 10);
    const state = await loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey);
    if (restoreResult.fullyRestored && state.trippedScripts.includes(scriptName)) {
      state.trippedScripts = state.trippedScripts.filter((s) => s !== scriptName);
      state.lastStateWriteAt = new Date().toISOString();
      await c.env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));
    }

    return c.json({ success: restoreResult.fullyRestored, ...restoreResult });
  });

  app.post('/admin/reset', async (c) => {
    const config = parseConfig(c.env);
    const restoreAll = c.req.query('restoreAll') === 'true';

    await c.env.DRIFTER_CONTROL.delete(GLOBAL_DISABLED_KEY);

    const restoredScripts: Array<{
      scriptName: string;
      fullyRestored: boolean;
      results: ActionResult[];
    }> = [];
    let wafRestore: ActionResult | null = null;

    if (restoreAll) {
      const snapshotList = await c.env.DRIFTER_CONTROL.list({ prefix: SNAPSHOT_PREFIX });
      for (const key of snapshotList.keys) {
        const scriptName = key.name.slice(SNAPSHOT_PREFIX.length);
        const res = await restoreScript(c.env, scriptName, fetchFn);
        restoredScripts.push({
          scriptName,
          fullyRestored: res.fullyRestored,
          results: res.results,
        });
      }

      const hasWafSnapshot = (await c.env.DRIFTER_CONTROL.get(WAF_SNAPSHOT_KEY)) !== null;
      if (hasWafSnapshot && config.waf) {
        wafRestore = await toggleWafKillSwitch(
          c.env,
          false,
          'Restored via /admin/reset?restoreAll=true',
          { ...config, dryRun: false },
          fetchFn
        );
      }
    }

    const cycleKey = startOfBillingCycle(new Date(), config.billingCycleDay)
      .toISOString()
      .slice(0, 10);
    const state = await loadWatchdogState(c.env.DRIFTER_CONTROL, cycleKey);
    if (restoreAll) {
      const failedSet = new Set(
        restoredScripts.filter((r) => !r.fullyRestored).map((r) => r.scriptName)
      );
      state.trippedScripts = state.trippedScripts.filter((s) => failedSet.has(s));
      if (wafRestore && wafRestore.status === 'ok') {
        state.wafEnabled = false;
      }
    } else {
      state.trippedScripts = [];
    }
    state.lastStateWriteAt = new Date().toISOString();
    await c.env.DRIFTER_CONTROL.put(STATE_KEY, JSON.stringify(state));

    return c.json({
      success: true,
      globalDisabledCleared: true,
      restoreAll,
      restoredScripts,
      wafRestore,
    });
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: DrifterEnv, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        if (controller.cron === '0 9 * * 1') {
          try {
            await runWeeklyReport(env);
          } catch (error) {
            console.error(
              JSON.stringify({
                level: 'error',
                message: 'Weekly report failed',
                error: error instanceof Error ? error.message : String(error),
              })
            );
          }
        }
        await runWatchdog(env);
      })()
    );
  },
  async tail(events: TraceItem[], env: DrifterEnv, ctx: ExecutionContext) {
    ctx.waitUntil(
      handleTailEvents(events, env).catch((error) => {
        console.error(
          JSON.stringify({
            level: 'error',
            message: 'Tail handler failed',
            error: error instanceof Error ? error.message : String(error),
          })
        );
      })
    );
  },
} satisfies ExportedHandler<DrifterEnv>;
