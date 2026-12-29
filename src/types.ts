export type PlanTier = 'free' | 'paid';

export type ControlPlaneAction = 'observability' | 'schedules' | 'subdomain' | 'kv' | 'waf';

export const VALID_CONTROL_PLANE_ACTIONS: ReadonlySet<ControlPlaneAction> = new Set([
  'observability',
  'schedules',
  'subdomain',
  'kv',
  'waf',
]);

type GeneratedOverrides =
  | 'CLOUDFLARE_ACCOUNT_ID'
  | 'PLAN_TIER'
  | 'BILLING_CYCLE_DAY'
  | 'DRY_RUN'
  | 'DRIFTER_SCRIPT_NAME'
  | 'PROTECTED_SCRIPTS'
  | 'CONTROL_PLANE_ACTIONS'
  | 'MAX_MONTHLY_OVERAGE_USD'
  | 'TAIL_ERROR_THRESHOLD';

export type DrifterEnv = Omit<Cloudflare.Env, GeneratedOverrides> & {
  DRIFTER_CONTROL: KVNamespace;
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  DISCORD_WEBHOOK_URL: string;
  DRIFTER_ADMIN_SECRET?: string;
  HEARTBEAT_URL?: string;
  PLAN_TIER?: string;
  BILLING_CYCLE_DAY?: string;
  DRY_RUN?: string;
  DRIFTER_SCRIPT_NAME?: string;
  PROTECTED_SCRIPTS?: string;
  CONTROL_PLANE_ACTIONS?: string;
  MAX_MONTHLY_OVERAGE_USD?: string;
  TAIL_ERROR_THRESHOLD?: string;
  WAF_ZONE_ID?: string;
  WAF_RULESET_ID?: string;
  WAF_RULE_ID?: string;
};

export interface WafConfig {
  zoneId: string;
  rulesetId: string;
  ruleId: string;
}

export interface DrifterConfig {
  planTier: PlanTier;
  billingCycleDay: number;
  dryRun: boolean;
  drifterScriptName: string;
  protectedScripts: Set<string>;
  actions: ControlPlaneAction[];
  maxMonthlyOverageUsd: number;
  tailErrorThreshold: number;
  waf: WafConfig | null;
}

export function parseConfig(env: Partial<DrifterEnv>): DrifterConfig {
  const planTier: PlanTier = env.PLAN_TIER?.trim().toLowerCase() === 'free' ? 'free' : 'paid';

  const parsedDay = Number.parseInt(env.BILLING_CYCLE_DAY ?? '1', 10);
  const billingCycleDay = Number.isFinite(parsedDay)
    ? Math.min(28, Math.max(1, parsedDay))
    : 1;

  const dryRun = env.DRY_RUN?.trim().toLowerCase() === 'true';

  const drifterScriptName = env.DRIFTER_SCRIPT_NAME?.trim() || 'drifter';

  const protectedScripts = new Set<string>([drifterScriptName]);
  if (env.PROTECTED_SCRIPTS) {
    for (const item of env.PROTECTED_SCRIPTS.split(',')) {
      const trimmed = item.trim();
      if (trimmed) protectedScripts.add(trimmed);
    }
  }

  const defaultActions: ControlPlaneAction[] = ['observability', 'schedules', 'kv'];
  let actions: ControlPlaneAction[] = defaultActions;
  if (env.CONTROL_PLANE_ACTIONS !== undefined) {
    const parsedActions = env.CONTROL_PLANE_ACTIONS.split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is ControlPlaneAction => VALID_CONTROL_PLANE_ACTIONS.has(s as ControlPlaneAction));
    actions = parsedActions.length > 0 ? Array.from(new Set(parsedActions)) : defaultActions;
  }

  const parsedOverageUsd = Number.parseFloat(env.MAX_MONTHLY_OVERAGE_USD ?? '10');
  const maxMonthlyOverageUsd =
    Number.isFinite(parsedOverageUsd) && parsedOverageUsd >= 0 ? parsedOverageUsd : 10;

  const parsedTailThreshold = Number.parseInt(env.TAIL_ERROR_THRESHOLD ?? '25', 10);
  const tailErrorThreshold =
    Number.isFinite(parsedTailThreshold) && parsedTailThreshold >= 1 ? parsedTailThreshold : 25;

  const zoneId = env.WAF_ZONE_ID?.trim() || '';
  const rulesetId = env.WAF_RULESET_ID?.trim() || '';
  const ruleId = env.WAF_RULE_ID?.trim() || '';
  const waf: WafConfig | null =
    zoneId && rulesetId && ruleId ? { zoneId, rulesetId, ruleId } : null;

  return {
    planTier,
    billingCycleDay,
    dryRun,
    drifterScriptName,
    protectedScripts,
    actions,
    maxMonthlyOverageUsd,
    tailErrorThreshold,
    waf,
  };
}

export interface ScriptMetrics {
  scriptName: string;
  requests: number;
  errors: number;
  errorRate: number;
  subrequests: number;
  cpuTimeP50Ms: number;
  cpuTimeP99Ms: number;
  estimatedCpuMs: number;
}

export interface QueueBacklogMetric {
  queueId: string;
  avgMessages: number;
  avgBytes: number;
}

export interface UsageReport {
  workers: {
    requests: number;
    errors: number;
    subrequests: number;
    cpuTimeP50Ms: number;
    cpuTimeP99Ms: number;
    estimatedCpuMs: number;
    topScripts: ScriptMetrics[];
  };
  kv: {
    reads: number;
    writes: number; // Includes write, delete, and list (all billed at $5.00/M after included)
  };
  d1: {
    rowsRead: number;
    rowsWritten: number;
  };
  r2: {
    classA: number;
    classB: number;
  };
  durableObjects: {
    requests: number;
    gbSeconds: number;
    rowsRead: number;
    rowsWritten: number;
  };
  queues: {
    billableOperations: number;
    backlogMessages: number;
    backlogBytes: number;
    topBacklogQueues: QueueBacklogMetric[];
  };
  startDate: string;
  endDate: string;
  warnings: string[];
}

export interface OverageLineItem {
  metric: string;
  label: string;
  overageUnits: number;
  estimatedUsd: number;
}

export interface OverageEstimate {
  totalUsd: number;
  breakdown: OverageLineItem[];
}

export interface Breach {
  scope: 'script' | 'daily' | 'monthly';
  severity: 'warning' | 'critical';
  metric: string;
  actual: number;
  limit: number;
  scriptName?: string;
  message: string;
}

export interface ActionResult {
  scriptName: string;
  action: ControlPlaneAction | 'protected';
  status: 'ok' | 'dry_run' | 'skipped' | 'failed';
  detail: string;
}

export interface ScriptSnapshot {
  scriptName: string;
  capturedAt: string;
  reason: string;
  observability: Record<string, unknown> | null;
  schedules: Array<{ cron: string }> | null;
  subdomain: { enabled: boolean; previews_enabled?: boolean } | null;
}

export interface WafSnapshot {
  zoneId: string;
  rulesetId: string;
  ruleId: string;
  capturedAt: string;
  reason: string;
  wasEnabled: boolean;
  rule: Record<string, unknown>;
}

export interface ObservabilityAuditFinding {
  scriptName: string;
  enabled: boolean;
  logsSamplingRate: number;
  tracesSamplingRate: number;
  reason: string;
}

export interface WatchdogState {
  lastRunAt: string | null;
  lastStatus: 'ok' | 'error';
  lastError: string | null;
  lastErrorAlertAt: string | null;
  lastStateWriteAt: string | null;
  lastAuditDate: string | null;
  billingCycleKey: string;
  warnedMtdKeys: string[];
  trippedScripts: string[];
  dryRunCooldowns: Record<string, string>;
  wafEnabled: boolean;
  consecutiveFailures: number;
}

export const PAID_MONTHLY_LIMITS = {
  workers: {
    requests: 10_000_000,
    estimatedCpuMs: 30_000_000,
  },
  kv: {
    reads: 10_000_000,
    writes: 1_000_000,
  },
  d1: {
    rowsRead: 25_000_000_000, // 25 billion rows/mo included on Workers Paid
    rowsWritten: 50_000_000,
  },
  r2: {
    classA: 1_000_000,
    classB: 10_000_000,
  },
  durableObjects: {
    requests: 1_000_000,
    gbSeconds: 400_000,
    rowsWritten: 50_000_000,
  },
  queues: {
    billableOperations: 1_000_000,
  },
} as const;

export const PAID_DAILY_LIMITS = {
  workers: {
    requests: 300_000,
    estimatedCpuMs: 1_000_000,
    errors: 10_000,
  },
  kv: {
    reads: 300_000,
    writes: 30_000,
  },
  d1: {
    rowsRead: 800_000_000,
    rowsWritten: 1_500_000,
  },
  r2: {
    classA: 30_000,
    classB: 300_000,
  },
  durableObjects: {
    requests: 30_000,
    gbSeconds: 13_000,
    rowsWritten: 1_500_000,
  },
  queues: {
    billableOperations: 30_000,
  },
} as const;

export const FREE_DAILY_LIMITS = {
  workers: {
    requests: 90_000,
    estimatedCpuMs: 100_000,
    errors: 5_000,
  },
  kv: {
    reads: 90_000,
    writes: 900,
  },
  d1: {
    rowsRead: 4_500_000,
    rowsWritten: 90_000,
  },
  r2: {
    classA: 30_000,
    classB: 300_000,
  },
  durableObjects: {
    requests: 30_000,
    gbSeconds: 13_000,
    rowsWritten: 90_000,
  },
  queues: {
    billableOperations: 9_000,
  },
} as const;

export const QUEUE_BACKLOG_LIMITS = {
  messages: 10_000,
  bytes: 50 * 1024 * 1024, // 50 MB
} as const;

export const SCRIPT_BURST_LIMITS = {
  requests: 50_000,
  subrequests: 25_000,
  errors: 500,
  minErrorRate: 0.25,
  estimatedCpuMs: 500_000,
} as const;
