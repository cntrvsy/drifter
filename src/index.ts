import { Hono } from 'hono';
import { CloudflareBindings, PAID_PLAN_LIMITS } from './types';
import { fetchUsageReport } from './cloudflare';
import { sendDiscordReport } from './discord';

const app = new Hono<{ Bindings: CloudflareBindings }>();

app.get('/', (c) => {
  return c.text('Drifter is active. Monitoring Cloudflare usage.');
});

// Manual trigger for testing (requires Authorization: Bearer <DRIFTER_ADMIN_SECRET or CLOUDFLARE_API_TOKEN>)
app.get('/test-report', async (c) => {
  const authHeader = c.req.header('Authorization');
  const expectedSecret = c.env.DRIFTER_ADMIN_SECRET || c.env.CLOUDFLARE_API_TOKEN;
  if (expectedSecret && authHeader !== `Bearer ${expectedSecret}`) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  try {
    const report = await fetchUsageReport(c.env);
    await sendDiscordReport(c.env.DISCORD_WEBHOOK_URL, report);
    return c.json({ success: true, message: 'Report sent to Discord!', report });
  } catch (error: any) {
    return c.json({ success: false, error: error.message }, 500);
  }
});

// The Cron Handler
export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledEvent, env: CloudflareBindings, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        try {
          // 1. Check for Emergency Kill Switch against Paid Plan Included Allowances
          const dailyReport = await fetchUsageReport(env, 1);
          const isOverLimit =
            dailyReport.workers.requests >= PAID_PLAN_LIMITS.workers.requests ||
            dailyReport.kv.reads >= PAID_PLAN_LIMITS.kv.reads ||
            dailyReport.kv.writes >= PAID_PLAN_LIMITS.kv.writes ||
            dailyReport.d1.rowsRead >= PAID_PLAN_LIMITS.d1.rowsRead ||
            dailyReport.d1.rowsWritten >= PAID_PLAN_LIMITS.d1.rowsWritten ||
            dailyReport.r2.classA >= PAID_PLAN_LIMITS.r2.classA ||
            dailyReport.r2.classB >= PAID_PLAN_LIMITS.r2.classB ||
            dailyReport.durableObjects.requests >= PAID_PLAN_LIMITS.durableObjects.requests;

          if (isOverLimit) {
            const alreadyDisabled = (await env.DRIFTER_CONTROL.get('DISABLED')) === 'true';
            if (!alreadyDisabled) {
              await env.DRIFTER_CONTROL.put('DISABLED', 'true');
              await sendDiscordReport(env.DISCORD_WEBHOOK_URL, dailyReport, true);
              console.error('CRITICAL: Usage limit exceeded. Kill switch engaged.');
            } else {
              console.warn('Kill switch already engaged; skipping duplicate KV write & Discord alert.');
            }
            return;
          }

          // 2. Weekly Report (Monday at 9:00 AM)
          if (event.cron === '0 9 * * 1') {
            const weeklyReport = await fetchUsageReport(env, 7);
            await sendDiscordReport(env.DISCORD_WEBHOOK_URL, weeklyReport, false);
            console.log('Weekly report sent successfully.');
          }
        } catch (error) {
          console.error('Failed to process scheduled task:', error);
        }
      })()
    );
  },
};
