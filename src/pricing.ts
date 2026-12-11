import { OverageEstimate, OverageLineItem, PAID_MONTHLY_LIMITS, UsageReport } from './types';

export const PAID_OVERAGE_RATES_PER_MILLION = {
  workersRequests: 0.30,
  workersCpuMs: 0.02,
  kvReads: 0.50,
  kvWrites: 5.00,
  d1RowsRead: 0.001,
  d1RowsWritten: 1.00,
  r2ClassA: 4.50,
  r2ClassB: 0.36,
  doRequests: 0.15,
  doGbSeconds: 12.50,
  doRowsWritten: 1.00,
  queuesOps: 0.40,
} as const;

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

export function estimateMonthlyOverage(report: UsageReport): OverageEstimate {
  const candidates: Array<{
    metric: string;
    label: string;
    actual: number;
    included: number;
    ratePerMillion: number;
  }> = [
    {
      metric: 'workers.requests',
      label: 'Workers Requests',
      actual: report.workers.requests,
      included: PAID_MONTHLY_LIMITS.workers.requests,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.workersRequests,
    },
    {
      metric: 'workers.estimatedCpuMs',
      label: 'Workers CPU-ms',
      actual: report.workers.estimatedCpuMs,
      included: PAID_MONTHLY_LIMITS.workers.estimatedCpuMs,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.workersCpuMs,
    },
    {
      metric: 'kv.reads',
      label: 'KV Reads',
      actual: report.kv.reads,
      included: PAID_MONTHLY_LIMITS.kv.reads,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.kvReads,
    },
    {
      metric: 'kv.writes',
      label: 'KV Writes/Lists/Deletes',
      actual: report.kv.writes,
      included: PAID_MONTHLY_LIMITS.kv.writes,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.kvWrites,
    },
    {
      metric: 'd1.rowsRead',
      label: 'D1 Rows Read',
      actual: report.d1.rowsRead,
      included: PAID_MONTHLY_LIMITS.d1.rowsRead,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.d1RowsRead,
    },
    {
      metric: 'd1.rowsWritten',
      label: 'D1 Rows Written',
      actual: report.d1.rowsWritten,
      included: PAID_MONTHLY_LIMITS.d1.rowsWritten,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.d1RowsWritten,
    },
    {
      metric: 'r2.classA',
      label: 'R2 Class A',
      actual: report.r2.classA,
      included: PAID_MONTHLY_LIMITS.r2.classA,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.r2ClassA,
    },
    {
      metric: 'r2.classB',
      label: 'R2 Class B',
      actual: report.r2.classB,
      included: PAID_MONTHLY_LIMITS.r2.classB,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.r2ClassB,
    },
    {
      metric: 'durableObjects.requests',
      label: 'DO Requests',
      actual: report.durableObjects.requests,
      included: PAID_MONTHLY_LIMITS.durableObjects.requests,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.doRequests,
    },
    {
      metric: 'durableObjects.gbSeconds',
      label: 'DO Duration (GB-s)',
      actual: report.durableObjects.gbSeconds,
      included: PAID_MONTHLY_LIMITS.durableObjects.gbSeconds,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.doGbSeconds,
    },
    {
      metric: 'durableObjects.rowsWritten',
      label: 'DO SQLite Rows Written',
      actual: report.durableObjects.rowsWritten,
      included: PAID_MONTHLY_LIMITS.durableObjects.rowsWritten,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.doRowsWritten,
    },
    {
      metric: 'queues.billableOperations',
      label: 'Queues Ops',
      actual: report.queues.billableOperations,
      included: PAID_MONTHLY_LIMITS.queues.billableOperations,
      ratePerMillion: PAID_OVERAGE_RATES_PER_MILLION.queuesOps,
    },
  ];

  const breakdown: OverageLineItem[] = [];
  let rawTotal = 0;

  for (const item of candidates) {
    const overageUnits = Math.max(0, item.actual - item.included);
    if (overageUnits <= 0) continue;

    const rawUsd = (overageUnits / 1_000_000) * item.ratePerMillion;
    rawTotal += rawUsd;

    breakdown.push({
      metric: item.metric,
      label: item.label,
      overageUnits,
      estimatedUsd: roundCents(rawUsd),
    });
  }

  breakdown.sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.overageUnits - a.overageUnits);

  return {
    totalUsd: roundCents(rawTotal),
    breakdown,
  };
}
