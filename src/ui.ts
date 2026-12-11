import { OverageEstimate, UsageReport, WatchdogState } from './types';

export interface DashboardInitialData {
  dryRun: boolean;
  planTier: string;
  billingCycleDay: number;
  maxMonthlyOverageUsd: number;
  tailErrorThreshold: number;
  actions: string[];
  protectedScripts: string[];
  globalDisabled: boolean;
  wafConfigured: boolean;
  wafSnapshotActive: boolean;
  state: WatchdogState;
  activeSnapshots: string[];
  mtdReport: UsageReport | null;
  mtdOverage: OverageEstimate | null;
  reportError: string | null;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pageShell(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <link href="https://cdn.jsdelivr.net/npm/daisyui@5" rel="stylesheet" type="text/css" />
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
</head>
<body class="min-h-screen bg-base-200 text-base-content">
  ${bodyHtml}
</body>
</html>`;
}

export function renderLoginPage(errorMessage?: string): string {
  const errorBanner = errorMessage
    ? `<div role="alert" class="alert alert-error mb-4"><span>${escapeHtml(errorMessage)}</span></div>`
    : '';

  return pageShell(
    'Drifter v2 — Admin Login',
    `<main class="min-h-screen flex items-center justify-center p-4">
      <div class="card bg-base-100 shadow-md w-full max-w-sm">
        <div class="card-body">
          <h1 class="card-title text-xl">Drifter v2 Control Panel</h1>
          <p class="text-sm text-base-content/70 mb-2">Enter your <code>DRIFTER_ADMIN_SECRET</code> to manage circuit breakers.</p>
          ${errorBanner}
          <form method="POST" action="/admin/login" class="flex flex-col gap-3">
            <label class="text-sm font-medium" for="admin-secret">Admin Secret</label>
            <input
              id="admin-secret"
              name="secret"
              type="password"
              required
              autocomplete="current-password"
              placeholder="Paste DRIFTER_ADMIN_SECRET"
              class="input w-full"
            />
            <button type="submit" class="btn btn-primary w-full mt-2">Sign In</button>
          </form>
        </div>
      </div>
    </main>`
  );
}

export function renderDashboardPage(data: DashboardInitialData): string {
  const modeBadge = data.dryRun
    ? `<span id="mode-badge" class="badge badge-warning">DRY RUN</span>`
    : `<span id="mode-badge" class="badge badge-error">LIVE GUARD</span>`;

  const killBadge = data.globalDisabled
    ? `<span id="global-badge" class="badge badge-error">TRIPPED</span>`
    : `<span id="global-badge" class="badge badge-success">ARMED</span>`;

  const wafText = !data.wafConfigured
    ? 'Not configured'
    : data.wafSnapshotActive || data.state.wafEnabled
      ? 'ACTIVE (Blocking)'
      : 'Standby';

  const overageTotal = data.mtdOverage ? `$${data.mtdOverage.totalUsd.toFixed(2)}` : 'N/A';
  const overageCap = `$${data.maxMonthlyOverageUsd.toFixed(2)} cap`;

  const topScripts = data.mtdReport?.workers.topScripts ?? [];
  const snapshotSet = new Set(data.activeSnapshots);
  const allScripts = Array.from(
    new Set([...topScripts.map((s) => s.scriptName), ...data.activeSnapshots, ...data.state.trippedScripts])
  );

  const scriptRowsHtml =
    allScripts.length === 0
      ? `<tr><td colspan="5" class="text-center text-base-content/60">No active scripts reported yet.</td></tr>`
      : allScripts
          .map((name) => {
            const metric = topScripts.find((s) => s.scriptName === name);
            const isProtected = data.protectedScripts.includes(name);
            const hasSnapshot = snapshotSet.has(name) || data.state.trippedScripts.includes(name);
            const reqText = metric ? metric.requests.toLocaleString() : '0';
            const errText = metric
              ? `${metric.errors.toLocaleString()} (${Math.round(metric.errorRate * 100)}%)`
              : '0 (0%)';
            const stateBadge = isProtected
              ? `<span class="badge badge-neutral badge-sm">Protected</span>`
              : hasSnapshot
                ? `<span class="badge badge-error badge-sm">Tripped</span>`
                : `<span class="badge badge-success badge-sm">Healthy</span>`;

            const actionsHtml = isProtected
              ? `<span class="text-xs text-base-content/50">Protected</span>`
              : `<div class="flex flex-wrap gap-2">
                  <button type="button" class="btn btn-xs btn-error" data-action="kill-script" data-script="${escapeHtml(name)}">Kill</button>
                  <button type="button" class="btn btn-xs" data-action="restore-script" data-script="${escapeHtml(name)}">Restore</button>
                </div>`;

            return `<tr>
              <td class="font-mono text-xs sm:text-sm">${escapeHtml(name)}</td>
              <td>${reqText}</td>
              <td>${errText}</td>
              <td>${stateBadge}</td>
              <td>${actionsHtml}</td>
            </tr>`;
          })
          .join('');

  const reportErrorBanner = data.reportError
    ? `<div role="alert" class="alert alert-warning mb-4"><span>MTD usage preview unavailable: ${escapeHtml(data.reportError)}</span></div>`
    : '';

  const wafButtonsHtml = data.wafConfigured
    ? `<button type="button" class="btn btn-sm btn-error" data-action="waf-enable">Enable WAF Kill Rule</button>
       <button type="button" class="btn btn-sm" data-action="waf-disable">Restore WAF Rule</button>`
    : '';

  return pageShell(
    'Drifter v2 — Control Panel',
    `<div class="navbar bg-base-100 shadow-sm px-4">
      <div class="navbar-start gap-2">
        <span class="font-bold text-lg">Drifter v2</span>
        ${modeBadge}
      </div>
      <div class="navbar-end gap-2">
        <form method="POST" action="/admin/logout">
          <button type="submit" class="btn btn-sm btn-ghost">Logout</button>
        </form>
      </div>
    </div>

    <main class="max-w-5xl mx-auto p-4 flex flex-col gap-4">
      <div id="status-banner" role="status" aria-live="polite" class="hidden alert"></div>
      ${reportErrorBanner}

      <div class="stats stats-vertical lg:stats-horizontal shadow bg-base-100 w-full">
        <div class="stat">
          <div class="stat-title">Global Kill Switch</div>
          <div class="stat-value text-xl mt-1">${killBadge}</div>
          <div class="stat-desc">Plan: ${escapeHtml(data.planTier)} | Cycle day: ${data.billingCycleDay}</div>
        </div>
        <div class="stat">
          <div class="stat-title">Est. MTD Overage</div>
          <div class="stat-value text-xl">${escapeHtml(overageTotal)}</div>
          <div class="stat-desc">${escapeHtml(overageCap)}</div>
        </div>
        <div class="stat">
          <div class="stat-title">Active Snapshots</div>
          <div class="stat-value text-xl" id="snapshots-count">${data.activeSnapshots.length}</div>
          <div class="stat-desc">Tripped scripts: ${data.state.trippedScripts.length}</div>
        </div>
        <div class="stat">
          <div class="stat-title">WAF Kill Switch</div>
          <div class="stat-value text-lg">${escapeHtml(wafText)}</div>
          <div class="stat-desc">Last run: ${escapeHtml(data.state.lastRunAt ? data.state.lastRunAt.slice(0, 19).replace('T', ' ') + 'Z' : 'Never')}</div>
        </div>
      </div>

      <section class="card bg-base-100 shadow-sm">
        <div class="card-body">
          <h2 class="card-title text-base">Quick Actions</h2>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-sm btn-primary" data-action="run-dry">Run Watchdog (Dry-Run)</button>
            <button type="button" class="btn btn-sm" data-action="audit">Audit Observability</button>
            <button type="button" class="btn btn-sm btn-warning" data-action="kill-obs">Kill All Observability</button>
            ${wafButtonsHtml}
            <button type="button" class="btn btn-sm btn-error" data-action="reset-all">Reset &amp; Restore All</button>
          </div>
          <p class="text-xs text-base-content/60 mt-1">
            Actions configured: <code>${escapeHtml(data.actions.join(', '))}</code> | Tail threshold: <code>${data.tailErrorThreshold}/60s</code>
          </p>
        </div>
      </section>

      <section class="card bg-base-100 shadow-sm">
        <div class="card-body">
          <h2 class="card-title text-base">Workers &amp; Snapshots</h2>
          <div class="overflow-x-auto">
            <table class="table table-sm">
              <thead>
                <tr>
                  <th>Script</th>
                  <th>MTD Requests</th>
                  <th>MTD Errors</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="scripts-tbody">
                ${scriptRowsHtml}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="audit-card" class="card bg-base-100 shadow-sm hidden">
        <div class="card-body">
          <h2 class="card-title text-base">Observability Audit Findings</h2>
          <ul id="audit-list" class="list-disc pl-5 text-sm flex flex-col gap-1"></ul>
        </div>
      </section>
    </main>

    <dialog id="confirm_modal" class="modal">
      <div class="modal-box">
        <h3 id="modal-title" class="font-bold text-lg">Confirm Action</h3>
        <p id="modal-message" class="py-4 text-sm"></p>
        <div class="modal-action">
          <form method="dialog" class="flex gap-2">
            <button class="btn btn-sm">Cancel</button>
            <button id="modal-confirm-btn" type="button" class="btn btn-sm btn-error">Confirm</button>
          </form>
        </div>
      </div>
      <form method="dialog" class="modal-backdrop">
        <button>close</button>
      </form>
    </dialog>

    <script>
      (() => {
        const banner = document.getElementById('status-banner');
        const modal = document.getElementById('confirm_modal');
        const modalTitle = document.getElementById('modal-title');
        const modalMsg = document.getElementById('modal-message');
        const modalConfirm = document.getElementById('modal-confirm-btn');
        const auditCard = document.getElementById('audit-card');
        const auditList = document.getElementById('audit-list');
        let pendingFn = null;

        function showBanner(text, kind) {
          banner.className = 'alert ' + (kind === 'error' ? 'alert-error' : kind === 'warning' ? 'alert-warning' : 'alert-success');
          banner.textContent = text;
        }

        function askConfirm(title, message, fn) {
          modalTitle.textContent = title;
          modalMsg.textContent = message;
          pendingFn = fn;
          modal.showModal();
        }

        modalConfirm.addEventListener('click', async () => {
          modal.close();
          if (pendingFn) {
            const fn = pendingFn;
            pendingFn = null;
            await fn();
          }
        });

        async function callApi(url, method) {
          const res = await fetch(url, { method, credentials: 'same-origin' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.error || ('Request failed: ' + res.status));
          }
          return data;
        }

        document.addEventListener('click', async (ev) => {
          const btn = ev.target.closest('button[data-action]');
          if (!btn) return;
          const action = btn.dataset.action;
          const script = btn.dataset.script;

          try {
            if (action === 'run-dry') {
              const out = await callApi('/admin/run?dryRun=true&forceMtd=true&forceAudit=true', 'POST');
              showBanner('Dry-run complete. Breaches: ' + (out.summary.burstBreaches.length + out.summary.dailyBreaches.length + out.summary.monthlyCriticals.length), 'success');
            } else if (action === 'audit') {
              const out = await callApi('/admin/audit', 'GET');
              auditList.replaceChildren();
              if (!out.findings || out.findings.length === 0) {
                const li = document.createElement('li');
                li.textContent = 'No high-sampling (>= 50%) Observability scripts found.';
                auditList.appendChild(li);
              } else {
                for (const f of out.findings) {
                  const li = document.createElement('li');
                  li.textContent = f.scriptName + ': ' + f.reason;
                  auditList.appendChild(li);
                }
              }
              auditCard.classList.remove('hidden');
              showBanner('Observability audit finished (' + (out.findings ? out.findings.length : 0) + ' finding(s)).', 'success');
            } else if (action === 'kill-obs') {
              askConfirm('Kill All Observability', 'Disable Observability logs & traces on all non-protected Workers?', async () => {
                await callApi('/admin/kill-observability', 'POST');
                showBanner('Observability shutoff executed. Reloading...', 'warning');
                setTimeout(() => location.reload(), 800);
              });
            } else if (action === 'waf-enable') {
              askConfirm('Enable WAF Kill Rule', 'Enable your configured WAF Custom Rule to block incoming domain traffic?', async () => {
                await callApi('/admin/waf/enable', 'POST');
                showBanner('WAF Kill Rule enabled. Reloading...', 'warning');
                setTimeout(() => location.reload(), 800);
              });
            } else if (action === 'waf-disable') {
              await callApi('/admin/waf/disable', 'POST');
              showBanner('WAF Kill Rule restored. Reloading...', 'success');
              setTimeout(() => location.reload(), 800);
            } else if (action === 'reset-all') {
              askConfirm('Reset & Restore All', 'Clear global kill switch and restore every snapshotted Worker & WAF rule?', async () => {
                await callApi('/admin/reset?restoreAll=true', 'POST');
                showBanner('All snapshots restored and switches cleared. Reloading...', 'success');
                setTimeout(() => location.reload(), 800);
              });
            } else if (action === 'kill-script' && script) {
              askConfirm('Kill Worker: ' + script, 'Trip circuit breaker actions on "' + script + '"?', async () => {
                await callApi('/admin/kill/' + encodeURIComponent(script), 'POST');
                showBanner('Circuit breaker triggered for ' + script + '. Reloading...', 'warning');
                setTimeout(() => location.reload(), 800);
              });
            } else if (action === 'restore-script' && script) {
              await callApi('/admin/restore/' + encodeURIComponent(script), 'POST');
              showBanner('Restored ' + script + '. Reloading...', 'success');
              setTimeout(() => location.reload(), 800);
            }
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'error');
          }
        });
      })();
    </script>`
  );
}
