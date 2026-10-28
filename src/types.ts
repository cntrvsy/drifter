export interface UsageReport {
  workers: {
    requests: number;
    cpuTimeAvg: number;
  };
  kv: {
    reads: number;
    writes: number;
  };
  d1: {
    rowsRead: number;
    rowsWritten: number;
  };
  r2: {
    classA: number; // Writes, lists, puts
    classB: number; // Reads, gets, heads
  };
  durableObjects: {
    requests: number;
  };
  startDate: string;
  endDate: string;
}

export interface CloudflareBindings {
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  DISCORD_WEBHOOK_URL: string;
  DRIFTER_ADMIN_SECRET?: string;
  DRIFTER_CONTROL: KVNamespace;
}

// Cloudflare Free Tier Limits (Daily aggregated)
export const FREE_TIER_LIMITS = {
  workers: {
    requests: 100_000,
  },
  kv: {
    reads: 50_000,
    writes: 5_000,
  },
  d1: {
    rowsRead: 833_333,
    rowsWritten: 50_000,
  },
  r2: {
    classA: 30_000,  // 1M free monthly / 30 days
    classB: 300_000, // 10M free monthly / 30 days
  },
  durableObjects: {
    requests: 30_000, // ~1M included monthly / 30 days
  },
};

// Cloudflare Workers $5/mo Paid Plan Included Daily Allowances
// (Trips kill-switch before any usage-based overage charges occur)
export const PAID_PLAN_LIMITS = {
  workers: {
    requests: 300_000, // ~10M included monthly / 30 days
  },
  kv: {
    reads: 300_000, // ~10M included monthly / 30 days
    writes: 30_000, // ~1M included monthly / 30 days
  },
  d1: {
    rowsRead: 800_000, // ~25M included monthly / 30 days
    rowsWritten: 1_500_000, // ~50M included monthly / 30 days
  },
  r2: {
    classA: 30_000, // 1M free monthly / 30 days
    classB: 300_000, // 10M free monthly / 30 days
  },
  durableObjects: {
    requests: 30_000, // ~1M included monthly / 30 days
  },
};

// Default Active Limits: Set to PAID_PLAN_LIMITS for $5/mo plan safety
export const FREE_TIER_LIMITS_ACTIVE = PAID_PLAN_LIMITS;
