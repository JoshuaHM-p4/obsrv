// One monitor tick: probe due sites, poll due Vercel accounts, then send pending alerts.
// State changes and their alerts are written in a single statement, so a crash between
// the two cannot lose an alert; sending happens afterwards from the `alerts` outbox.

import { probe } from './probe.ts'
import type { Notifier } from './notify.ts'
import {
  type AlertDraft,
  type Deployment,
  deploymentAlerts,
  nextSiteState,
  nextTokenState,
  siteDownAlert,
  siteRecoveredAlert,
  type SiteStatus,
  type TokenState,
  type TokenStatus,
} from './rules.ts'
import { checkToken, listDeployments } from './vercel.ts'

// deno-lint-ignore no-explicit-any
export type Row = Record<string, any>

/** Runs one parameterized statement (`$1`, `$2`, ...) and returns its rows. */
export type Query = (text: string, params: unknown[]) => Promise<Row[]>

export interface TickDeps {
  query: Query
  fetch: typeof fetch
  notifiers: Notifier[]
  heartbeatUrl?: string | null
  now?: () => Date
}

export interface TickSummary {
  sitesChecked: number
  transitions: string[]
  accountsPolled: number
  alertsSent: number
  alertsPending: number
  errors: string[]
}

const ALERT_MAX_ATTEMPTS = 10
const ALERT_BATCH = 25

export async function runTick(deps: TickDeps): Promise<TickSummary> {
  const now = deps.now ?? (() => new Date())
  const errors: string[] = []
  const transitions: string[] = []

  const [sitesChecked, accountsPolled] = await Promise.all([
    checkDueSites(deps, now, transitions, errors),
    pollDueAccounts(deps, now, errors),
  ])
  const alertsSent = await dispatchAlerts(deps, errors)
  const [{ pending }] = await deps.query(
    'select count(*)::int as pending from public.alerts where sent_at is null',
    [],
  )

  // Dead man's switch: an external service alerts if these pings stop.
  if (deps.heartbeatUrl && errors.length === 0) {
    try {
      const res = await deps.fetch(deps.heartbeatUrl, { signal: AbortSignal.timeout(5_000) })
      await res.body?.cancel()
    } catch (err) {
      errors.push(`heartbeat: ${message(err)}`)
    }
  }

  return { sitesChecked, transitions, accountsPolled, alertsSent, alertsPending: pending, errors }
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

// Claiming moves next_check_at forward in the same statement, so overlapping ticks never probe a site twice.
// The 15 s slack keeps a site on a 60 s interval due on every one-minute cron run.
const CLAIM_SITES = `
update public.sites
set next_check_at = now() + make_interval(secs => interval_seconds - 15)
where enabled and next_check_at <= now()
returning id, name, url, timeout_ms, expect_text, failure_threshold, status, consecutive_failures, failing_since`

const RECORD_CHECK = `
with chk as (
  insert into public.checks (site_id, ok, status_code, latency_ms, error)
  values ($1::int, $2::boolean, $3::int, $4::int, $5::text)
), opened as (
  insert into public.incidents (site_id, started_at, cause)
  select s.id, coalesce(s.failing_since, now()), $5::text
  from public.sites s
  where s.id = $1::int and $8::text = 'down'
), closed as (
  update public.incidents set resolved_at = now()
  where site_id = $1::int and resolved_at is null and $8::text = 'recovered'
), alerted as (
  insert into public.alerts (kind, site_id, message)
  select case $8::text when 'down' then 'site_down' else 'site_recovered' end, $1::int, $9::text
  where $8::text is not null
)
update public.sites
set status = $6::text,
    consecutive_failures = $7::int,
    failing_since = case when $2::boolean then null else coalesce(failing_since, now()) end,
    status_changed_at = case when status is distinct from $6::text then now() else status_changed_at end,
    last_checked_at = now(),
    last_status_code = $3::int,
    last_latency_ms = $4::int,
    last_error = $5::text
where id = $1::int`

async function checkDueSites(deps: TickDeps, now: () => Date, transitions: string[], errors: string[]): Promise<number> {
  const sites = await deps.query(CLAIM_SITES, [])
  await Promise.all(sites.map(async (site) => {
    try {
      const result = await probe(deps.fetch, { url: site.url, timeoutMs: site.timeout_ms, expectText: site.expect_text })
      const next = nextSiteState(
        { status: site.status as SiteStatus, consecutiveFailures: site.consecutive_failures },
        result.ok,
        site.failure_threshold,
      )
      const identity: { name: string; url: string } = { name: site.name, url: site.url }
      const alert = next.transition === 'down'
        ? siteDownAlert(identity, result.error, next.consecutiveFailures)
        : next.transition === 'recovered'
        ? siteRecoveredAlert(identity, site.failing_since, now())
        : null
      await deps.query(RECORD_CHECK, [
        site.id,
        result.ok,
        result.statusCode,
        result.latencyMs,
        result.error,
        next.status,
        next.consecutiveFailures,
        next.transition,
        alert?.message ?? null,
      ])
      if (next.transition) transitions.push(`${site.name}: ${next.transition}`)
    } catch (err) {
      errors.push(`site ${site.id} (${site.name}): ${message(err)}`)
    }
  }))
  return sites.length
}

// ---------------------------------------------------------------------------
// Vercel accounts
// ---------------------------------------------------------------------------

const CLAIM_ACCOUNTS = `
update public.vercel_accounts a
set next_poll_at = now() + make_interval(secs => a.poll_interval_seconds - 15)
from vault.decrypted_secrets v
where a.enabled and a.next_poll_at <= now() and v.id = a.token_secret_id
returning a.id, a.label, a.last_polled_at, a.token_status, a.token_expires_at, a.token_expiry_alerted_at,
  v.decrypted_secret as token`

const PREVIOUS_STATES = `
select id, state from public.deployments
where id in (select jsonb_array_elements_text($1::text::jsonb))`

const RECORD_POLL = `
with dep as (
  insert into public.deployments as cur
    (id, account_id, project_name, project_id, target, state, url, inspector_url, branch, commit_message,
     error_code, error_message, created_at)
  select d.id, $1::int, d.project_name, d.project_id, d.target, d.state, d.url, d.inspector_url, d.branch,
    d.commit_message, d.error_code, d.error_message, to_timestamp(d.created_ms / 1000.0)
  from jsonb_to_recordset($2::text::jsonb) as d(
    id text, project_name text, project_id text, target text, state text, url text, inspector_url text,
    branch text, commit_message text, error_code text, error_message text, created_ms bigint)
  on conflict (id) do update
  set state = excluded.state,
      url = excluded.url,
      inspector_url = excluded.inspector_url,
      error_code = excluded.error_code,
      error_message = excluded.error_message,
      updated_at = now()
  where (cur.state, cur.url, cur.error_code) is distinct from (excluded.state, excluded.url, excluded.error_code)
), al as (
  insert into public.alerts (kind, account_id, deployment_id, message)
  select a.kind, $1::int, a.deployment_id, a.message
  from jsonb_to_recordset($3::text::jsonb) as a(kind text, deployment_id text, message text)
)
update public.vercel_accounts
set last_polled_at = case when $4::boolean then now() else last_polled_at end,
    last_poll_error = $5::text,
    token_status = $6::text,
    token_expires_at = $7::timestamptz,
    token_expiry_alerted_at = $8::timestamptz
where id = $1::int`

async function pollDueAccounts(deps: TickDeps, now: () => Date, errors: string[]): Promise<number> {
  const accounts = await deps.query(CLAIM_ACCOUNTS, [])
  await Promise.all(accounts.map(async (account) => {
    try {
      await pollAccount(deps, now, account)
    } catch (err) {
      errors.push(`account ${account.id} (${account.label}): ${message(err)}`)
    }
  }))
  return accounts.length
}

async function pollAccount(deps: TickDeps, now: () => Date, account: Row): Promise<void> {
  const label: string = account.label
  const prevToken = {
    status: account.token_status as TokenStatus,
    expiresAt: account.token_expires_at as Date | null,
    expiryAlertedAt: account.token_expiry_alerted_at as Date | null,
  }

  // Vercel API failures are recorded on the account (dashboard) instead of failing the tick.
  let token: TokenState & { alerts: AlertDraft[] } = { ...prevToken, alerts: [] }
  let deployments: Deployment[] = []
  let pollError: string | null = null
  try {
    token = nextTokenState(label, prevToken, await checkToken(deps.fetch, account.token), now())
    if (token.status === 'valid') deployments = await listDeployments(deps.fetch, account.token)
  } catch (err) {
    pollError = message(err)
  }

  const previous = deployments.length === 0 ? [] : await deps.query(PREVIOUS_STATES, [
    JSON.stringify(deployments.map((d) => d.id)),
  ])
  const previousStates = new Map(previous.map((row) => [row.id as string, row.state as string]))
  const alerts = [
    ...token.alerts,
    ...deploymentAlerts(label, deployments, previousStates, account.last_polled_at == null, now()),
  ]
  const synced = pollError === null && token.status === 'valid'

  await deps.query(RECORD_POLL, [
    account.id,
    JSON.stringify(deployments.map((d) => ({
      id: d.id,
      project_name: d.projectName,
      project_id: d.projectId,
      target: d.target,
      state: d.state,
      url: d.url,
      inspector_url: d.inspectorUrl,
      branch: d.branch,
      commit_message: d.commitMessage,
      error_code: d.errorCode,
      error_message: d.errorMessage,
      created_ms: d.createdAt,
    }))),
    JSON.stringify(alerts.map((a) => ({ kind: a.kind, deployment_id: a.deploymentId, message: a.message }))),
    synced,
    pollError ?? (token.status === 'invalid' ? 'Token rejected by Vercel' : null),
    token.status,
    token.expiresAt?.toISOString() ?? null,
    token.expiryAlertedAt?.toISOString() ?? null,
  ])
}

// ---------------------------------------------------------------------------
// Alert outbox
// ---------------------------------------------------------------------------

// Claimed alerts get last_attempt_at = now(), so a concurrent tick skips them for 2 minutes.
const CLAIM_ALERTS = `
update public.alerts
set attempts = attempts + 1, last_attempt_at = now()
where id in (
  select id from public.alerts
  where sent_at is null
    and attempts < ${ALERT_MAX_ATTEMPTS}
    and (last_attempt_at is null or last_attempt_at < now() - interval '2 minutes')
  order by id
  limit ${ALERT_BATCH}
  for update skip locked
)
returning id::text as id, message`

const FINISH_ALERT = `
update public.alerts
set sent_at = case when $2::boolean then now() end,
    last_error = $3::text
where id = $1::bigint`

async function dispatchAlerts(deps: TickDeps, errors: string[]): Promise<number> {
  if (deps.notifiers.length === 0) {
    errors.push('No alert channel configured: set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID and/or DISCORD_WEBHOOK_URL')
    return 0
  }
  const claimed = await deps.query(CLAIM_ALERTS, [])
  claimed.sort((a, b) => Number(a.id) - Number(b.id))
  let sent = 0
  for (const alert of claimed) {
    const results = await Promise.allSettled(deps.notifiers.map((n) => n.send(alert.message)))
    const failures = results.flatMap((r, i) => r.status === 'rejected' ? [`${deps.notifiers[i].name}: ${message(r.reason)}`] : [])
    // Sent once any channel delivered it; retrying would duplicate it on the working channels.
    const delivered = failures.length < results.length
    await deps.query(FINISH_ALERT, [alert.id, delivered, failures.length ? failures.join('; ') : null])
    if (delivered) sent++
    if (failures.length) errors.push(`alert ${alert.id}: ${failures.join('; ')}`)
  }
  return sent
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
