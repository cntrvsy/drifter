import { FetchFn } from './cloudflare';
import { estimateMonthlyOverage } from './pricing';
import { ActionResult, Breach, UsageReport } from './types';

function formatShortDate(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ') + 'Z';
}

function statusIcon(status: ActionResult['status']): string {
  if (status === 'ok') return '✅';
  if (status === 'dry_run') return '🧪';
  if (status === 'skipped') return '🛡️';
  return '❌';
}

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function postDiscordEmbed(
  webhookUrl: string,
  embed: Record<string, unknown>,
  fetchFn: FetchFn = fetch
): Promise<void> {
  if (!webhookUrl) {
    throw new Error('DISCORD_WEBHOOK_URL is not configured');
  }

  const response = await fetchFn(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [embed] }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Discord webhook failed (${response.status}): ${body}`);
  }
}

export async function sendUsageReport(
  webhookUrl: string,
  report: UsageReport,
  options: { title?: string; color?: number; showOverage?: boolean } = {},
  fetchFn: FetchFn = fetch
): Promise<void> {
  const topScriptsLines = report.workers.topScripts
    .slice(0, 5)
    .map(
      (s) =>
        `• \`${s.scriptName}\`: ${s.requests.toLocaleString()} reqs, ${s.errors.toLocaleString()} errs (${Math.round(s.errorRate * 100)}%), ~${s.estimatedCpuMs.toLocaleString()} CPU-ms`
    );

  const queuesLines = [`**Billable Ops:** ${report.queues.billableOperations.toLocaleString()}`];
  if (report.queues.backlogMessages > 0 || report.queues.backlogBytes > 0) {
    queuesLines.push(
      `**Avg Backlog:** ${report.queues.backlogMessages.toLocaleString()} msgs / ${formatBytesMb(report.queues.backlogBytes)}`
    );
  }

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    {
      name: '⚡ Workers',
      value: [
        `**Requests:** ${report.workers.requests.toLocaleString()}`,
        `**Errors:** ${report.workers.errors.toLocaleString()}`,
        `**Subrequests:** ${report.workers.subrequests.toLocaleString()}`,
        `**CPU P50 / P99:** ${report.workers.cpuTimeP50Ms.toFixed(2)}ms / ${report.workers.cpuTimeP99Ms.toFixed(2)}ms`,
        `**Est. Total CPU:** ${report.workers.estimatedCpuMs.toLocaleString()}ms`,
      ].join('\n'),
      inline: true,
    },
    {
      name: '📦 KV Storage',
      value: [
        `**Reads:** ${report.kv.reads.toLocaleString()}`,
        `**Writes / Lists / Deletes:** ${report.kv.writes.toLocaleString()}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: '🗄️ D1 Database',
      value: [
        `**Rows Read:** ${report.d1.rowsRead.toLocaleString()}`,
        `**Rows Written:** ${report.d1.rowsWritten.toLocaleString()}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: '🪣 R2 Storage',
      value: [
        `**Class A (Write/List):** ${report.r2.classA.toLocaleString()}`,
        `**Class B (Read):** ${report.r2.classB.toLocaleString()}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: '🧱 Durable Objects',
      value: [
        `**Requests:** ${report.durableObjects.requests.toLocaleString()}`,
        `**Duration:** ${report.durableObjects.gbSeconds.toFixed(2)} GB-s`,
        `**SQLite Rows Written:** ${report.durableObjects.rowsWritten.toLocaleString()}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: '📬 Queues',
      value: queuesLines.join('\n'),
      inline: true,
    },
  ];

  const overage = estimateMonthlyOverage(report);
  if (options.showOverage || overage.totalUsd > 0) {
    const drivers = overage.breakdown
      .slice(0, 3)
      .map((item) => `${item.label}: ~$${item.estimatedUsd.toFixed(2)}`)
      .join(' | ');
    fields.push({
      name: '💵 Est. Overage (above Paid included)',
      value: drivers ? `**~$${overage.totalUsd.toFixed(2)}** (${drivers})` : '**$0.00** (within included allowances)',
      inline: false,
    });
  }

  if (topScriptsLines.length > 0) {
    fields.push({
      name: '🏆 Top Scripts',
      value: topScriptsLines.join('\n').slice(0, 1024),
      inline: false,
    });
  }

  if (report.warnings.length > 0) {
    fields.push({
      name: '⚠️ Metric Warnings',
      value: report.warnings.join('\n').slice(0, 1024),
      inline: false,
    });
  }

  await postDiscordEmbed(
    webhookUrl,
    {
      title: options.title ?? '🏮 Drifter v2 - Cloudflare Usage Report',
      description: `Window: **${formatShortDate(report.startDate)}** → **${formatShortDate(report.endDate)}**`,
      color: options.color ?? 0x5865f2,
      fields,
      footer: { text: 'Drifter v2 Billing Guardian' },
      timestamp: new Date().toISOString(),
    },
    fetchFn
  );
}

export async function sendEmergencyAlert(
  webhookUrl: string,
  title: string,
  breaches: Breach[],
  actionResults: ActionResult[],
  report?: UsageReport,
  dryRun: boolean = false,
  fetchFn: FetchFn = fetch
): Promise<void> {
  const breachLines = breaches.slice(0, 10).map((b) => `• ${b.message}`);
  const actionLines = actionResults
    .slice(0, 15)
    .map((a) => `${statusIcon(a.status)} \`${a.scriptName}\` [${a.action}]: ${a.detail}`);

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    {
      name: '🔥 Detected Breaches',
      value: (breachLines.length > 0 ? breachLines.join('\n') : 'Manual trigger').slice(0, 1024),
      inline: false,
    },
    {
      name: dryRun ? '🧪 Dry-Run Circuit Breaker Actions' : '🛑 Control-Plane Actions Taken',
      value: (actionLines.length > 0 ? actionLines.join('\n') : 'No actions configured').slice(0, 1024),
      inline: false,
    },
  ];

  if (report) {
    const overage = estimateMonthlyOverage(report);
    fields.push({
      name: '📊 Snapshot Summary',
      value: [
        `Workers: ${report.workers.requests.toLocaleString()} reqs (${report.workers.errors.toLocaleString()} errs)`,
        `KV Writes/Lists: ${report.kv.writes.toLocaleString()} | DO GB-s: ${report.durableObjects.gbSeconds.toFixed(1)}`,
        `Queues Backlog: ${report.queues.backlogMessages.toLocaleString()} msgs | Est. Overage: ~$${overage.totalUsd.toFixed(2)}`,
      ].join('\n'),
      inline: false,
    });
  }

  fields.push({
    name: '🔧 Restore Command',
    value: 'Open `/admin` or call `POST /admin/restore/:scriptName` / `POST /admin/reset?restoreAll=true` once fixed.',
    inline: false,
  });

  await postDiscordEmbed(
    webhookUrl,
    {
      title: dryRun ? `🧪 [DRY RUN] ${title}` : `🚨 ${title}`,
      description: dryRun
        ? 'Dry-run mode is active — no live scripts were modified.'
        : 'Automated control-plane circuit breakers engaged to stop runaway billing.',
      color: dryRun ? 0xf59e0b : 0xef4444,
      fields,
      footer: { text: 'Drifter v2 Circuit Breaker' },
      timestamp: new Date().toISOString(),
    },
    fetchFn
  );
}

export async function sendSoftWarning(
  webhookUrl: string,
  title: string,
  description: string,
  items: string[],
  fetchFn: FetchFn = fetch
): Promise<void> {
  await postDiscordEmbed(
    webhookUrl,
    {
      title: `⚠️ ${title}`,
      description,
      color: 0xf59e0b,
      fields: [
        {
          name: 'Details',
          value: (items.length > 0 ? items.map((i) => `• ${i}`).join('\n') : 'None').slice(0, 1024),
          inline: false,
        },
      ],
      footer: { text: 'Drifter v2 Proactive Guard' },
      timestamp: new Date().toISOString(),
    },
    fetchFn
  );
}

export async function sendWatchdogFailureAlert(
  webhookUrl: string,
  errorMessage: string,
  fetchFn: FetchFn = fetch
): Promise<void> {
  await postDiscordEmbed(
    webhookUrl,
    {
      title: '💀 Drifter Watchdog Failed',
      description: 'Drifter encountered an error while checking your Cloudflare usage. Automated monitoring may be degraded!',
      color: 0xdc2626,
      fields: [
        {
          name: 'Error',
          value: `\`\`\`\n${errorMessage.slice(0, 950)}\n\`\`\``,
          inline: false,
        },
      ],
      footer: { text: 'Drifter v2 Dead-Man Alert' },
      timestamp: new Date().toISOString(),
    },
    fetchFn
  );
}
