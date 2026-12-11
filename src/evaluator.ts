import { estimateMonthlyOverage } from './pricing';
import {
  Breach,
  DrifterConfig,
  FREE_DAILY_LIMITS,
  PAID_DAILY_LIMITS,
  PAID_MONTHLY_LIMITS,
  QUEUE_BACKLOG_LIMITS,
  SCRIPT_BURST_LIMITS,
  ScriptMetrics,
  UsageReport,
} from './types';

export function startOfBillingCycle(now: Date, billingCycleDay: number): Date {
  const safeDay = Math.min(28, Math.max(1, Math.trunc(billingCycleDay || 1)));
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const currentDay = now.getUTCDate();

  if (currentDay >= safeDay) {
    return new Date(Date.UTC(year, month, safeDay, 0, 0, 0, 0));
  }
  return new Date(Date.UTC(year, month - 1, safeDay, 0, 0, 0, 0));
}

export function evaluateScriptBursts(
  scripts: ScriptMetrics[],
  config: DrifterConfig
): Breach[] {
  const breaches: Breach[] = [];

  for (const script of scripts) {
    if (config.protectedScripts.has(script.scriptName)) {
      continue;
    }

    if (
      script.errors >= SCRIPT_BURST_LIMITS.errors &&
      script.errorRate >= SCRIPT_BURST_LIMITS.minErrorRate
    ) {
      breaches.push({
        scope: 'script',
        severity: 'critical',
        metric: 'script.error_loop',
        actual: script.errors,
        limit: SCRIPT_BURST_LIMITS.errors,
        scriptName: script.scriptName,
        message: `${script.scriptName}: ${script.errors.toLocaleString()} errors (${Math.round(script.errorRate * 100)}% error rate) in 15m`,
      });
    }

    if (script.subrequests >= SCRIPT_BURST_LIMITS.subrequests) {
      breaches.push({
        scope: 'script',
        severity: 'critical',
        metric: 'script.subrequests',
        actual: script.subrequests,
        limit: SCRIPT_BURST_LIMITS.subrequests,
        scriptName: script.scriptName,
        message: `${script.scriptName}: ${script.subrequests.toLocaleString()} subrequests in 15m (limit ${SCRIPT_BURST_LIMITS.subrequests.toLocaleString()})`,
      });
    }

    if (script.requests >= SCRIPT_BURST_LIMITS.requests) {
      breaches.push({
        scope: 'script',
        severity: 'critical',
        metric: 'script.requests',
        actual: script.requests,
        limit: SCRIPT_BURST_LIMITS.requests,
        scriptName: script.scriptName,
        message: `${script.scriptName}: ${script.requests.toLocaleString()} requests in 15m (limit ${SCRIPT_BURST_LIMITS.requests.toLocaleString()})`,
      });
    }

    if (script.estimatedCpuMs >= SCRIPT_BURST_LIMITS.estimatedCpuMs) {
      breaches.push({
        scope: 'script',
        severity: 'critical',
        metric: 'script.estimatedCpuMs',
        actual: script.estimatedCpuMs,
        limit: SCRIPT_BURST_LIMITS.estimatedCpuMs,
        scriptName: script.scriptName,
        message: `${script.scriptName}: ~${script.estimatedCpuMs.toLocaleString()} CPU-ms in 15m (limit ${SCRIPT_BURST_LIMITS.estimatedCpuMs.toLocaleString()})`,
      });
    }
  }

  return breaches;
}

export function evaluateDailyUsage(
  report: UsageReport,
  config: DrifterConfig
): Breach[] {
  const limits = config.planTier === 'free' ? FREE_DAILY_LIMITS : PAID_DAILY_LIMITS;
  const breaches: Breach[] = [];

  const checks: Array<{ metric: string; actual: number; limit: number; label: string }> = [
    {
      metric: 'workers.requests',
      actual: report.workers.requests,
      limit: limits.workers.requests,
      label: 'Workers requests (24h)',
    },
    {
      metric: 'workers.estimatedCpuMs',
      actual: report.workers.estimatedCpuMs,
      limit: limits.workers.estimatedCpuMs,
      label: 'Workers est. CPU-ms (24h)',
    },
    {
      metric: 'workers.errors',
      actual: report.workers.errors,
      limit: limits.workers.errors,
      label: 'Workers errors (24h)',
    },
    {
      metric: 'kv.reads',
      actual: report.kv.reads,
      limit: limits.kv.reads,
      label: 'KV reads (24h)',
    },
    {
      metric: 'kv.writes',
      actual: report.kv.writes,
      limit: limits.kv.writes,
      label: 'KV writes/deletes/lists (24h)',
    },
    {
      metric: 'd1.rowsRead',
      actual: report.d1.rowsRead,
      limit: limits.d1.rowsRead,
      label: 'D1 rows read (24h)',
    },
    {
      metric: 'd1.rowsWritten',
      actual: report.d1.rowsWritten,
      limit: limits.d1.rowsWritten,
      label: 'D1 rows written (24h)',
    },
    {
      metric: 'r2.classA',
      actual: report.r2.classA,
      limit: limits.r2.classA,
      label: 'R2 Class A ops (24h)',
    },
    {
      metric: 'r2.classB',
      actual: report.r2.classB,
      limit: limits.r2.classB,
      label: 'R2 Class B ops (24h)',
    },
    {
      metric: 'durableObjects.requests',
      actual: report.durableObjects.requests,
      limit: limits.durableObjects.requests,
      label: 'Durable Objects requests (24h)',
    },
    {
      metric: 'durableObjects.gbSeconds',
      actual: Math.round(report.durableObjects.gbSeconds),
      limit: limits.durableObjects.gbSeconds,
      label: 'Durable Objects GB-s (24h)',
    },
    {
      metric: 'durableObjects.rowsWritten',
      actual: report.durableObjects.rowsWritten,
      limit: limits.durableObjects.rowsWritten,
      label: 'Durable Objects SQLite rows written (24h)',
    },
    {
      metric: 'queues.billableOperations',
      actual: report.queues.billableOperations,
      limit: limits.queues.billableOperations,
      label: 'Queues billable ops (24h)',
    },
    {
      metric: 'queues.backlogMessages',
      actual: report.queues.backlogMessages,
      limit: QUEUE_BACKLOG_LIMITS.messages,
      label: 'Queues avg backlog messages',
    },
    {
      metric: 'queues.backlogBytes',
      actual: report.queues.backlogBytes,
      limit: QUEUE_BACKLOG_LIMITS.bytes,
      label: 'Queues avg backlog bytes',
    },
  ];

  for (const check of checks) {
    if (check.actual >= check.limit) {
      breaches.push({
        scope: 'daily',
        severity: 'critical',
        metric: check.metric,
        actual: check.actual,
        limit: check.limit,
        message: `${check.label}: ${check.actual.toLocaleString()} >= ${check.limit.toLocaleString()}`,
      });
    }
  }

  return breaches;
}

export function evaluateMonthlyUsage(
  report: UsageReport,
  config: DrifterConfig
): { warnings: Breach[]; criticals: Breach[] } {
  if (config.planTier === 'free') {
    return { warnings: [], criticals: [] };
  }

  const warnings: Breach[] = [];
  const criticals: Breach[] = [];

  const checks: Array<{ metric: string; actual: number; limit: number; label: string }> = [
    {
      metric: 'workers.requests',
      actual: report.workers.requests,
      limit: PAID_MONTHLY_LIMITS.workers.requests,
      label: 'Workers requests (MTD)',
    },
    {
      metric: 'workers.estimatedCpuMs',
      actual: report.workers.estimatedCpuMs,
      limit: PAID_MONTHLY_LIMITS.workers.estimatedCpuMs,
      label: 'Workers est. CPU-ms (MTD)',
    },
    {
      metric: 'kv.reads',
      actual: report.kv.reads,
      limit: PAID_MONTHLY_LIMITS.kv.reads,
      label: 'KV reads (MTD)',
    },
    {
      metric: 'kv.writes',
      actual: report.kv.writes,
      limit: PAID_MONTHLY_LIMITS.kv.writes,
      label: 'KV writes/deletes/lists (MTD)',
    },
    {
      metric: 'd1.rowsRead',
      actual: report.d1.rowsRead,
      limit: PAID_MONTHLY_LIMITS.d1.rowsRead,
      label: 'D1 rows read (MTD)',
    },
    {
      metric: 'd1.rowsWritten',
      actual: report.d1.rowsWritten,
      limit: PAID_MONTHLY_LIMITS.d1.rowsWritten,
      label: 'D1 rows written (MTD)',
    },
    {
      metric: 'r2.classA',
      actual: report.r2.classA,
      limit: PAID_MONTHLY_LIMITS.r2.classA,
      label: 'R2 Class A ops (MTD)',
    },
    {
      metric: 'r2.classB',
      actual: report.r2.classB,
      limit: PAID_MONTHLY_LIMITS.r2.classB,
      label: 'R2 Class B ops (MTD)',
    },
    {
      metric: 'durableObjects.requests',
      actual: report.durableObjects.requests,
      limit: PAID_MONTHLY_LIMITS.durableObjects.requests,
      label: 'Durable Objects requests (MTD)',
    },
    {
      metric: 'durableObjects.gbSeconds',
      actual: Math.round(report.durableObjects.gbSeconds),
      limit: PAID_MONTHLY_LIMITS.durableObjects.gbSeconds,
      label: 'Durable Objects GB-s (MTD)',
    },
    {
      metric: 'durableObjects.rowsWritten',
      actual: report.durableObjects.rowsWritten,
      limit: PAID_MONTHLY_LIMITS.durableObjects.rowsWritten,
      label: 'Durable Objects SQLite rows written (MTD)',
    },
    {
      metric: 'queues.billableOperations',
      actual: report.queues.billableOperations,
      limit: PAID_MONTHLY_LIMITS.queues.billableOperations,
      label: 'Queues billable ops (MTD)',
    },
  ];

  for (const check of checks) {
    const ratio = check.limit > 0 ? check.actual / check.limit : 0;
    const pct = Math.round(ratio * 100);

    if (ratio >= 0.95) {
      criticals.push({
        scope: 'monthly',
        severity: 'critical',
        metric: check.metric,
        actual: check.actual,
        limit: check.limit,
        message: `${check.label}: ${check.actual.toLocaleString()} / ${check.limit.toLocaleString()} (${pct}%)`,
      });
    } else if (ratio >= 0.8) {
      warnings.push({
        scope: 'monthly',
        severity: 'warning',
        metric: check.metric,
        actual: check.actual,
        limit: check.limit,
        message: `${check.label}: ${check.actual.toLocaleString()} / ${check.limit.toLocaleString()} (${pct}%)`,
      });
    }
  }

  const overage = estimateMonthlyOverage(report);
  const cap = config.maxMonthlyOverageUsd;
  if (cap === 0 && overage.totalUsd > 0) {
    criticals.push({
      scope: 'monthly',
      severity: 'critical',
      metric: 'monthly.overage_usd',
      actual: overage.totalUsd,
      limit: 0,
      message: `Estimated MTD overage ~$${overage.totalUsd.toFixed(2)} exceeds $0.00 cap`,
    });
  } else if (cap > 0) {
    if (overage.totalUsd >= cap) {
      criticals.push({
        scope: 'monthly',
        severity: 'critical',
        metric: 'monthly.overage_usd',
        actual: overage.totalUsd,
        limit: cap,
        message: `Estimated MTD overage ~$${overage.totalUsd.toFixed(2)} >= $${cap.toFixed(2)} cap`,
      });
    } else if (overage.totalUsd >= cap * 0.8) {
      warnings.push({
        scope: 'monthly',
        severity: 'warning',
        metric: 'monthly.overage_usd',
        actual: overage.totalUsd,
        limit: cap,
        message: `Estimated MTD overage ~$${overage.totalUsd.toFixed(2)} / $${cap.toFixed(2)} cap`,
      });
    }
  }

  return { warnings, criticals };
}
