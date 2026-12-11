# Drifter v2

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cntrvsy/drifter)

**Drifter v2** is a Cloudflare billing guardian and automated circuit breaker built on Hono and Cloudflare Workers. It monitors your account via Cloudflare's GraphQL Analytics API every 5 minutes (plus optional real-time Tail Workers) and takes real control-plane actions via the Cloudflare REST API when a retry loop, fan-out bug, or runaway service threatens your budget.

---

## Features

- **Control-Plane Kill Switches (with Snapshot & Restore):** Disables **Workers Observability (logs & traces)**, clears **Cron Triggers**, disables **`workers.dev` subdomains**, sets per-script/global KV kill keys, and optionally enables a pre-created **WAF Custom Rule** — saving pre-kill snapshots in KV so you can cleanly restore everything from `/admin` or the API.
- **15-Minute Per-Script Retry-Loop & Real-Time Tail Detection:** Groups `workersInvocationsAdaptive` by `scriptName` (with `orderBy: [sum_requests_DESC]`) to catch error storms, subrequest fan-outs, and CPU bursts. Attach Drifter as a **Tail Consumer** on high-risk crawler/queue Workers to trip circuit breakers within **seconds** on exception/CPU-exceeded storms (`TAIL_ERROR_THRESHOLD`, default `25` in `60s`).
- **`DrifterGuard` RPC Service Binding (30s Cache, Fail-Open):** Exported `WorkerEntrypoint` (`DrifterGuard`) lets your other Workers check Drifter via an internal Service Binding instead of sharing KV IDs — cutting KV reads by ~99% and failing open on transient KV errors. Includes drop-in Hono, Queue (`batch.ackAll()`), and Cron wrappers in `src/client.ts`.
- **Billing-Cycle MTD, Overage USD Cap & Queue Backlog Monitoring:** Tracks cumulative usage from `BILLING_CYCLE_DAY`, computes estimated overage dollars (`MAX_MONTHLY_OVERAGE_USD`, default `$10`), warns at **80%** / trips at **100%**, and monitors `queuesBacklogAdaptiveGroups` for stuck consumers.
- **Mobile-First `/admin` Control Panel:** Built-in Hono + daisyUI 5 web UI at `/admin` authenticated with `DRIFTER_ADMIN_SECRET` via HMAC-SHA256 signed `HttpOnly` cookies.

---

## Defense-in-Depth: Pair Drifter with Native Cloudflare Controls

Drifter covers the gaps Cloudflare does not hard-cap (**Observability**, **KV**, **D1**, **R2**, **Queues**, and **per-script retry loops**), and pairs best with Cloudflare's native controls:

1. **Native Workers Spending Limit (Edge-Level Hard Block for Requests + CPU):**
   Configure in **Manage Account > Billing > Spend Management** or via `cf` CLI:
   ```bash
   cf billing spend-policies create
   ```
   Blocked invocations return Error `1103` at Cloudflare's edge with **\$0 billed** for blocked requests. *(Spend Management covers Workers requests & CPU only, not Observability, KV, or R2.)*
2. **Multi-Tier Budget Alerts:** In **Manage Account > Billing > Billable Usage**, configure stepped alerts (e.g., \$10, \$25, \$50, \$100).
3. **Observability & Queue Hygiene:** Use `head_sampling_rate: 0.01`–`0.05` (or `persist: false`) in production, and configure bounded `max_retries` + dead-letter queues on Queue consumers.

---

## Setup & Safe Rollout

### 1. Create a Cloudflare API Token

Go to **My Profile > API Tokens > Create Custom Token** (Cloudflare's policy-based token builder):

1. **Policy 1 (leave top-left scope dropdown on `Entire Account`):**
   - Under **Analytics & Logs** -> check **Account Analytics > Read** *(required for GraphQL usage & Queue backlog queries)*
   - Under **Developer Platform** -> check **Workers > Editor** *(required for control-plane kill/restore; replaces legacy `Workers Scripts: Edit` — or use **Workers > Metadata Read-Only** for dry-run/audits only)*
2. **Policy 2 *(Optional — only if using the WAF Custom Rule kill switch)*:**
   - Click **+ Add policy** at the bottom.
   - Change the new policy's top-left scope dropdown from **`Entire Account`** to **Zones / Specific Zone** (select your domain).
   - Under **App Security** -> check **Zone WAF > Edit**. *(Note: under `Entire Account` you will only see `Account WAF`, which is Enterprise/account-level and not what you need here — switching the policy scope to a Zone reveals `Zone WAF`.)*

### 2. Configure `wrangler.jsonc`

Drifter keeps its own `DRIFTER_CONTROL` KV namespace to store pre-kill snapshots (`snapshot:script:*`, `snapshot:waf`), watchdog state/cooldowns, and kill flags. Your **other** Workers do **not** need this KV binding if you use the `DrifterGuard` Service Binding below.

`wrangler.jsonc` is gitignored for your private IDs, while `wrangler.toml` is the public template. Create your KV namespace and write `wrangler.jsonc` as valid JSONC:

```bash
npx wrangler kv namespace create DRIFTER_CONTROL
```

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "drifter",
  "main": "src/index.ts",
  "compatibility_date": "2026-05-04",
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.05 }
  },
  "triggers": {
    "crons": ["0 9 * * 1", "*/5 * * * *"]
  },
  "kv_namespaces": [
    { "binding": "DRIFTER_CONTROL", "id": "YOUR_KV_NAMESPACE_ID" }
  ],
  "vars": {
    "CLOUDFLARE_ACCOUNT_ID": "YOUR_CLOUDFLARE_ACCOUNT_ID",
    "PLAN_TIER": "paid",
    "BILLING_CYCLE_DAY": "1",
    "DRY_RUN": "true",
    "DRIFTER_SCRIPT_NAME": "drifter",
    "PROTECTED_SCRIPTS": "drifter",
    "CONTROL_PLANE_ACTIONS": "observability,schedules,kv",
    "MAX_MONTHLY_OVERAGE_USD": "10",
    "TAIL_ERROR_THRESHOLD": "25"
    // Optional WAF Custom Rule Kill Switch:
    // "WAF_ZONE_ID": "",
    // "WAF_RULESET_ID": "",
    // "WAF_RULE_ID": ""
  }
}
```

> **Tip:** `CONTROL_PLANE_ACTIONS` supports `observability`, `schedules`, `subdomain`, `kv`, and `waf`. Set `MAX_MONTHLY_OVERAGE_USD` to `"0"` to enforce a zero-overage cap.

### 3. Upload Secrets

```bash
npx wrangler secret put CLOUDFLARE_API_TOKEN
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put DRIFTER_ADMIN_SECRET
# Optional external dead-man heartbeat (e.g. Healthchecks.io):
# npx wrangler secret put HEARTBEAT_URL
```

### 4. Test Safely & Go Live

1. **Local dev test (`npm run dev`):**
   Create a `.dev.vars` file (gitignored) with `CLOUDFLARE_API_TOKEN`, `DISCORD_WEBHOOK_URL`, and `DRIFTER_ADMIN_SECRET`. Run `npm run dev`, open `http://localhost:8787/admin`, sign in, and click **Audit Observability** and **Run Watchdog (Dry-Run)** to confirm GraphQL queries and Discord alerts work.
2. **Live dry-run deploy (`DRY_RUN: "true"`):**
   Run `npm run deploy`, open `https://drifter.<your-subdomain>.workers.dev/admin`, log in, and test **Audit Observability** + **Run Watchdog (Dry-Run)**.
3. **End-to-end Kill -> Restore test on one dummy/non-critical Worker:**
   Override `dryRun` for a single test call:
   ```bash
   curl -X POST "https://drifter.<your-subdomain>.workers.dev/admin/kill/my-test-worker" \
     -H "Authorization: Bearer $DRIFTER_ADMIN_SECRET" \
     -H "Content-Type: application/json" \
     -d '{"dryRun": false, "actions": ["observability", "kv"], "reason": "live test"}'
   ```
   Verify `my-test-worker` shows as **Tripped** in `/admin` (with Observability off), then click **Restore** in `/admin` to verify its original settings come back cleanly.
4. **Go live:** Change `"DRY_RUN": "false"` in `wrangler.jsonc` and run `npm run deploy`.

---

## Integrating Drifter Into Your Other Workers (Best DX)

> **Architecture note:** Only **Drifter** needs the `DRIFTER_CONTROL` KV binding. Your other Workers can connect via the `DrifterGuard` **Service Binding** (30s isolate cache, zero KV IDs to share, fail-open on KV hiccups). Existing Workers checking `DRIFTER_CONTROL.get("DISABLED")` directly also remain compatible.

### Option A: `DrifterGuard` RPC Service Binding (Recommended)

Add the service binding to your **other** Worker's `wrangler.jsonc`:

```jsonc
{
  "services": [
    {
      "binding": "DRIFTER",
      "service": "drifter",
      "entrypoint": "DrifterGuard"
    }
  ]
}
```

**Zero-extra-files inline check** (add `DRIFTER: { isBlocked(scriptName?: string): Promise<boolean> }` to your `Env` type):

```ts
if (await env.DRIFTER.isBlocked("my-crawler")) {
  return new Response("Service Temporarily Unavailable", {
    status: 503,
    headers: { "Retry-After": "3600" },
  });
}
```

**Or copy [`src/client.ts`](./src/client.ts)** into your Worker repo as `./drifter-client.ts` for 1-line Hono, Queue, and Cron wrappers:

```ts
import { Hono } from "hono";
import { drifterMiddleware, withDrifterQueue, withDrifterScheduled, type DrifterGuardService } from "./drifter-client";

interface Env {
  DRIFTER: DrifterGuardService;
}

const app = new Hono<{ Bindings: Env }>();
app.use("*", drifterMiddleware("my-crawler"));
app.get("/", (c) => c.text("OK"));

export default {
  fetch: app.fetch,
  // Automatically calls batch.ackAll() if tripped so queues never infinite-retry
  queue: withDrifterQueue("my-crawler", async (batch, env, ctx) => {
    for (const msg of batch.messages) {
      msg.ack();
    }
  }),
  scheduled: withDrifterScheduled("my-crawler", async (controller, env, ctx) => {
    // Scheduled job...
  }),
};
```

### Option B: Real-Time Tail Consumer (Zero App Code Changes)

Attach Drifter as a tail consumer on high-risk crawler or queue Workers in their `wrangler.jsonc`:

```jsonc
{
  "tail_consumers": [{ "service": "drifter" }]
}
```

If that Worker hits `TAIL_ERROR_THRESHOLD` (default `25`) `exception` / `exceededCpu` / `exceededMemory` outcomes within 60 seconds, Drifter's `tail()` handler immediately fires its circuit breaker (`observability`, `schedules`, `kv`) with a 5-minute KV cooldown.

### Option C: Optional WAF Custom Rule Kill Switch (Custom Domains)

1. In your zone's **Security > WAF > Custom rules**, create a rule matching your Worker custom domain(s) with **Block** (or a custom 503 response), and leave it **Disabled**.
2. Find your `WAF_ZONE_ID` (Zone Overview sidebar -> **Zone ID**), then fetch your `WAF_RULESET_ID` (`result.id`) and `WAF_RULE_ID` (`result.rules[].id`):
   ```bash
   curl -s "https://api.cloudflare.com/client/v4/zones/$WAF_ZONE_ID/rulesets/phases/http_request_firewall_custom/entrypoint" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   ```
3. Set `WAF_ZONE_ID`, `WAF_RULESET_ID`, and `WAF_RULE_ID` in `wrangler.jsonc` and include `waf` in `CONTROL_PLANE_ACTIONS`.
4. When account-wide limits trip (or when you tap **Enable WAF Kill Rule** in `/admin`), Drifter snapshots and enables the rule at Cloudflare's edge (`$0` Worker cost), and restores its previous state on `/admin/reset?restoreAll=true`.

---

## Endpoints & Control Panel

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /` | Public | Health check (`{ status: "ok", version: "2.0.0" }`) |
| `GET /admin` | Cookie / Bearer | Mobile-friendly daisyUI Control Panel |
| `GET /admin/login` | Public | Login form (`DRIFTER_ADMIN_SECRET` -> `HttpOnly` cookie) |
| `POST /admin/logout` | Public | Clears session cookie |
| `GET /admin/status` | Cookie / Bearer | Config, `DISABLED` state, watchdog state, active snapshots |
| `GET /admin/report?days=1` | Cookie / Bearer | Usage report + `overageEstimate` (`days=1..30` or `scope=mtd`) |
| `GET /admin/audit` | Cookie / Bearer | Audit all non-protected Workers for `>= 50%` Observability sampling |
| `POST /admin/run` | Cookie / Bearer | Run watchdog on demand (`?dryRun=true\|false`, `?forceMtd=true`) |
| `POST /admin/kill/:scriptName` | Cookie / Bearer | Panic-kill one Worker |
| `POST /admin/kill-observability` | Cookie / Bearer | Shut off Observability across all non-protected Workers |
| `POST /admin/waf/enable` \| `disable` | Cookie / Bearer | Toggle or restore the configured WAF Custom Rule |
| `POST /admin/restore/:scriptName` | Cookie / Bearer | Restore a Worker from its KV snapshot |
| `POST /admin/reset` | Cookie / Bearer | Clear global `DISABLED` (`?restoreAll=true` restores scripts + WAF) |

---

## Development & Verification

```bash
npm run cf-typegen   # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm test             # Bundle and run unit tests with Node's test runner
npm run build:check  # Dry-run Wrangler bundle check
```
