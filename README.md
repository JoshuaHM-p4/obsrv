# vercel-uptime-monitor

Watches client sites hosted on several separate Vercel Hobby accounts and sends alerts to Telegram or Discord, so you find out about outages even when you're away from your laptop.

- **Uptime:** every minute, GETs each production URL. After 3 failures in a row (configurable) it sends a 🔴 DOWN alert and opens an incident. The first success afterwards sends ✅ RECOVERED with the downtime.
- **Deploys:** every 5 minutes, polls the Vercel REST API with one token per account and alerts when a production build fails. A failed build doesn't take the site down, because Vercel keeps serving the previous deployment, so this is a separate alert.
- **Tokens:** warns once a day during the week before a Vercel token expires, and once when Vercel rejects it.
- **Dashboard:** a static page that shows status, the last 40 checks, 24 h / 7 d uptime, incidents, deploys and token health.

Everything runs on Supabase, not Vercel, so a Vercel outage can't take the monitor down with your sites.

```mermaid
flowchart LR
  cron["pg_cron, every minute"] -->|pg_net + secret key| fn["Edge Function monitor-tick"]
  fn -->|GET| sites["Client sites"]
  fn -->|"/v5/user/tokens/current, /v7/deployments"| vercel["Vercel API, one token per account"]
  fn -->|state + alerts in one statement| db[("Postgres: sites, checks, incidents, deployments, alerts")]
  fn -->|pending alerts, retried| chat["Telegram / Discord"]
  fn -->|heartbeat| hc["healthchecks.io"]
  dash["Static dashboard"] -->|Data API, RLS: operators only| db
```

## Layout

| Path | What it is |
|---|---|
| `supabase/migrations/…_monitor_schema.sql` | Tables, RLS, dashboard views, and `monitor_private.*` admin helpers |
| `supabase/migrations/…_monitor_cron.sql` | `monitor-tick` (every minute) and `monitor-retention` (daily) jobs |
| `supabase/functions/monitor-tick/index.ts` | Edge Function entry point (checks the secret key, connects to Postgres) |
| `supabase/functions/_shared/` | `tick.ts` (orchestration and SQL), `rules.ts` (pure alert logic), `probe.ts`, `vercel.ts`, `notify.ts` |
| `dashboard/` | Static dashboard (HTML, CSS, JS, no build step) |
| `tests/` | Unit tests plus an integration test that runs the real migrations and tick on PGlite |

## Setup

You need a Supabase project that is separate from the client sites (the free plan works), Node 22.18+, and the Supabase CLI via `npx supabase`.

### 1. Push the schema

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push
```

### 2. Store the cron secrets in Vault

Get the project URL and the secret key named `default` from **Project Settings → API keys**. In the SQL editor, run:

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
select vault.create_secret('<secret key "default">', 'monitor_secret_key');
```

### 3. Configure alert channels and deploy the function

Set up Telegram:

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Add the bot to your group and send any message in the group.
3. Open `https://api.telegram.org/bot<token>/getUpdates` and copy `chat.id`. Group IDs are negative.

```bash
npx supabase secrets set TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_CHAT_ID=-100123456
# Optional:
npx supabase secrets set DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
npx supabase secrets set HEARTBEAT_URL=https://hc-ping.com/<uuid>
npx supabase functions deploy monitor-tick
```

`HEARTBEAT_URL` is the monitor's own dead man's switch. Create a free check on [healthchecks.io](https://healthchecks.io) with a 1-minute period and a few minutes of grace, and connect it to the same Telegram. The tick pings it only after a clean run. If the Supabase project is paused or alerts can't be delivered, the pings stop and healthchecks.io alerts you.

### 4. Add each Vercel account

Each friend creates a token in their own account (**Account Settings → Tokens**, scope: their personal account) and sets an expiry. The token is stored in Supabase Vault, never in a table:

```sql
select monitor_private.add_vercel_account('josh', '<vercel token>');
select monitor_private.add_vercel_account('mark', '<vercel token>');

-- Later:
select monitor_private.rotate_vercel_token('josh', '<new token>');
select monitor_private.remove_vercel_account('mark');
```

The first poll of an account only records its deploy history, so adding an account doesn't replay old failures as alerts.

### 5. Add sites

Use production or custom domains. Preview URLs behind Deployment Protection return 401.

```sql
insert into public.sites (name, url, account_id, vercel_project)
values ('Bakery Co', 'https://bakeryco.ph',
        (select id from public.vercel_accounts where label = 'josh'), 'bakery-web');

-- Probe a health endpoint and require some text in the response:
insert into public.sites (name, url, expect_text, failure_threshold)
values ('Clinic API', 'https://smileclinic.com/api/health', '"ok":true', 2);
```

`account_id` and `vercel_project` (the Vercel project name) are optional. They link the site to its latest production deploy on the dashboard.

| Column | Default | Meaning |
|---|---|---|
| `interval_seconds` | 60 | Seconds between checks (minimum 60) |
| `failure_threshold` | 3 | Failures in a row before a DOWN alert |
| `timeout_ms` | 10000 | Request timeout (1000–15000) |
| `expect_text` | null | Text the response body must contain |
| `enabled` | true | Set to false to pause checks |
| `favicon_url` | null | Optional HTTP(S) brand icon; otherwise the dashboard tries the site's `/favicon.ico` |

Manage monitors in Supabase **Table Editor → public → sites**: insert a row with `name` and `url`, edit configuration fields, or set `enabled = false` to pause without removing history. Deleting a site permanently deletes its checks, incidents and associated alerts; pause instead when you want to retain them. The dashboard is read-only. Favicons load directly from the configured URL without sending the dashboard URL as a referrer; unavailable icons show the site's initial.

A homepage that returns 200 doesn't prove the app works, because Vercel serves cached pages even when the database is down. Where a site has a backend, probe an `/api/health` route that queries the database and sends `Cache-Control: no-store`. On Hobby, every probe counts as one function invocation (about 43k a month at a 60 s interval). Raise `interval_seconds` if a site is close to its limit.

### 6. Dashboard

1. In **Authentication → Users**, create a user for each operator. In **Authentication → Sign In / Providers**, turn off "Allow new users to sign up".
2. Run `select monitor_private.add_operator('you@example.com');` for each operator. Signed-in users who aren't operators see nothing (RLS).
3. Put the project URL and the **publishable** key in `dashboard/config.js`. Both are safe to publish; never put the secret key there.
4. Host `dashboard/` on a static host or open it locally with `npx http-server dashboard`. The hosted Obsrv dashboard uses Vercel with `dashboard` as its root directory; pushes to `main` trigger production deployments. Alerts don't depend on the dashboard.

The dashboard fetches recorded results every 30 seconds. **Refresh now** fetches the latest stored results; it does not force an extra probe. Six monitor summaries fit in a two-column desktop overview; phones use a compact single-column list. **Needs attention** filters impaired monitors. Expand a monitor’s **Details** for recent checks, an accessible check table, check-based uptime with sample coverage, its configured cadence and confirmation threshold, and deployment tracking.

The verdict distinguishes confirmed outages, provisional failures, unknown results, paused monitors, and overdue checks. A probe is stale after two configured intervals plus 30 seconds; confirmed downtime stays visible as last-known down when overdue. Vercel synchronization is separately marked stale after two account polling intervals plus 60 seconds. An uptime-only monitor does not require a Vercel account.

Site status loads independently of deployment history and connections. A failed secondary request does not hide available site results. The UI preserves expanded details and keyboard focus across refreshes and reports notification-delivery problems near the overview.

Dashboard access uses a separate Supabase operator account, not a Vercel or GitHub login. For forgotten passwords or missing operator access, the workspace owner manages users under Supabase Authentication, then grants operator membership as described above; public self-registration is not needed.

## How it behaves

- **No duplicate work:** sites and accounts are claimed by moving `next_check_at` / `next_poll_at` forward in the same `UPDATE`, so overlapping ticks never probe or poll the same thing twice.
- **No lost alerts:** a state change, its incident and its alert row are written in one statement. Sending happens afterwards from the `alerts` table, with up to 10 attempts spaced at least 2 minutes apart. An alert counts as sent once any channel accepts it.
- **Vercel API errors** (outages, rate limits) are stored in the account's `last_poll_error` and shown on the dashboard. They don't trigger alerts and don't block the heartbeat.
- **Retention:** checks are kept for 30 days, sent alerts for 90 days, and `cron.job_run_details` for 7 days.

## Caveats

- **Vercel Hobby is for non-commercial use.** Client sites on Hobby can be paused under Vercel's fair use rules. The monitor reports a pause as a failing check (the alert includes Vercel's `x-vercel-error` code when present) but can't prevent it.
- **Supabase's free plan pauses inactive projects.** The heartbeat in step 3 is how you find out if that happens.
- **Probes come from one region** (the region of the Edge Function). A regional network problem looks like an outage. The failure threshold absorbs short blips.
- `pg_net` keeps request headers, including the secret key, in `net.http_request_queue` until each request is sent. Any database role that can log in can read them during that window.

## Development

```bash
npm install
npm test        # unit tests + PGlite integration test (migrations, ticks, RLS, cron)
npm run check   # deno type-check of the Edge Function and tests
```
