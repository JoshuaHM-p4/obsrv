// Pure monitoring domain model: rows from the Data API in, honest states out.
// Every classification of a site or account lives here so no caller re-derives it.
//
// Principle: absence of evidence is never reassuring. "Up" requires a recent
// successful check; "down" is never softened by staleness; unknown stays unknown.

// ---------------------------------------------------------------------------
// Constants (mirror backend defaults; rows override them per site / account)
// ---------------------------------------------------------------------------

export const DEFAULT_SITE_INTERVAL_SECONDS = 60
export const DEFAULT_FAILURE_THRESHOLD = 3
/** A site is stale once its newest check is older than STALE_INTERVALS * interval + GRACE. */
export const SITE_STALE_INTERVALS = 2
export const SITE_STALE_GRACE_SECONDS = 30

export const DEFAULT_ACCOUNT_POLL_SECONDS = 300
export const ACCOUNT_STALE_INTERVALS = 2
/** Accounts are claimed by a one-minute scheduler tick, so allow a full tick of slack. */
export const ACCOUNT_STALE_GRACE_SECONDS = 60
export const TOKEN_EXPIRY_WARNING_DAYS = 7

/** Uptime windows reported by site_overview. */
export const UPTIME_WINDOWS = {
  '24h': { seconds: 86_400, label: '24 h', samplesKey: 'checks_24h', firstKey: 'first_check_24h', uptimeKey: 'uptime_24h' },
  '7d': { seconds: 604_800, label: '7 d', samplesKey: 'checks_7d', firstKey: 'first_check_7d', uptimeKey: 'uptime_7d' },
}
/** Fraction of expected checks below which a window is called sparse. */
const SPARSE_RATIO = 0.9

/** Sort priority: lower is more urgent. Gaps leave room for refinements. */
const SITE_PRIORITY = { down: 0, stale: 10, failing: 20, unknown: 30, up: 50, paused: 60 }
const ACCOUNT_PRIORITY = {
  invalid: 0,
  expired: 1,
  error: 2,
  unsynced: 10,
  stale: 11,
  unverified: 12,
  expiring: 20,
  healthy: 50,
  disabled: 60,
}

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

/** Epoch ms for an ISO string, or null for null / unparseable values. */
export function toMs(iso) {
  if (iso == null || iso === '') return null
  const ms = typeof iso === 'number' ? iso : Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Raw elapsed ms (clamped at 0 for clock skew); classification compares this, never rounded seconds. */
const elapsedMsOf = (ms, now) => (ms == null ? null : Math.max(0, now - ms))
/** Rounded seconds, for display only. */
const ageSecondsOf = (ms, now) => (ms == null ? null : Math.round(elapsedMsOf(ms, now) / 1000))

/** "45s", "12m", "3h 5m", "2d 4h". */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
}

/** Configured cadence as words: 60 -> "1 min", 300 -> "5 min", 45 -> "45 s". */
export function formatInterval(seconds) {
  const s = Math.round(seconds)
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`
  if (s >= 60 && s % 60 === 0) return `${s / 60} min`
  return `${s} s`
}

export function formatDate(ms) {
  return ms == null ? 'unknown date' : new Date(ms).toLocaleDateString()
}

export function formatTime(ms) {
  return ms == null ? 'unknown time' : new Date(ms).toLocaleTimeString()
}

export function formatDateTime(ms) {
  return ms == null ? 'unknown time' : new Date(ms).toLocaleString()
}

export const plural = (n, one, many = `${one}s`) => (n === 1 ? one : many)

/** A time range is ambiguous without dates when it crosses midnight or is not from today. */
export function rangeNeedsDate(firstMs, lastMs, now = Date.now()) {
  if (firstMs == null || lastMs == null) return false
  const day = (ms) => new Date(ms).toDateString()
  return day(firstMs) !== day(lastMs) || day(lastMs) !== day(now)
}

/** Stable DOM id for a site row; used for problem-to-row navigation. */
export const siteDomId = (id) => `site-${id}`
/** Stable DOM id for an account row. */
export const accountDomId = (id) => `account-${id}`

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

/**
 * Classify one site. Precedence (first match wins), chosen so an outage is never hidden:
 *   paused  > down > unknown (never checked) > stale > failing > unknown (no status) > up
 *
 * - paused: enabled = false. Checks are intentionally off; not an attention item.
 * - down: status is confirmed down. Stays `down` even when its evidence is stale
 *   (label becomes "Last known down" and `stale` is true) so an outage can never
 *   decay into a neutral "unknown". Staleness is exposed, not substituted.
 * - unknown: no last_checked_at, nothing has ever been observed.
 * - stale: newest check older than 2 * interval_seconds + 30 s. The last-known status
 *   remains in `lastKnown`; `failures` keeps any provisional failure count.
 * - failing: below-threshold failure streak, "Failing k/threshold"; not a confirmed outage.
 * - up: recent check, status up, zero failures. The only state that counts as healthy.
 *
 * Returns { key, label, tone, attention, priority, summary, stale, ageSeconds,
 *   staleAfterSeconds, intervalSeconds, failures, threshold, lastKnown, lastCheckedMs }.
 * `summary` is one honest sentence for the row (empty when up).
 */
export function siteState(site, now = Date.now()) {
  const intervalSeconds = positive(site.interval_seconds, DEFAULT_SITE_INTERVAL_SECONDS)
  const threshold = positive(site.failure_threshold, DEFAULT_FAILURE_THRESHOLD)
  const failures = Math.max(0, Number(site.consecutive_failures) || 0)
  const lastCheckedMs = toMs(site.last_checked_at)
  const ageSeconds = ageSecondsOf(lastCheckedMs, now)
  const staleAfterSeconds = SITE_STALE_INTERVALS * intervalSeconds + SITE_STALE_GRACE_SECONDS
  const stale = lastCheckedMs != null && elapsedMsOf(lastCheckedMs, now) > staleAfterSeconds * 1000
  const lastKnown = site.status === 'up' || site.status === 'down' ? site.status : 'unknown'
  const error = site.last_error ? String(site.last_error) : null

  const facts = { stale, ageSeconds, staleAfterSeconds, intervalSeconds, failures, threshold, lastKnown, lastCheckedMs }
  const build = (key, label, tone, attention, summary, priority = SITE_PRIORITY[key]) =>
    ({ key, label, tone, attention, priority, summary, ...facts })
  const lateNote = () =>
    `Last check ${formatDuration(ageSeconds)} ago; one is expected every ${formatInterval(intervalSeconds)}.`

  if (!site.enabled) {
    const tail = lastKnown === 'unknown' ? '' : ` Last known status: ${lastKnown}.`
    return build('paused', 'Paused', 'idle', false, `Checks are turned off.${tail}`)
  }

  if (site.status === 'down') {
    const sinceMs = toMs(site.failing_since) ?? toMs(site.status_changed_at)
    const since = sinceMs == null ? '' : ` since ${formatDuration(ageSecondsOf(sinceMs, now))} ago`
    if (stale) {
      return build('down', 'Last known down', 'down', true,
        `Confirmed down${since}; checks are overdue. ${lateNote()}${error ? ` Last error: ${error}.` : ''}`)
    }
    return build('down', 'Down', 'down', true, `${error ?? 'Checks are failing'}${since}.`)
  }

  if (lastCheckedMs == null) {
    return build('unknown', 'Awaiting first check', 'idle', true, 'No check has been recorded yet, so there is no evidence either way.')
  }

  if (stale) {
    const provisional = failures > 0
      ? `The last recorded check failed (${failures} of ${threshold}${error ? `: ${error}` : ''}). `
      : `Last known status: ${lastKnown}. `
    return build('stale', 'Stale', 'warn', true,
      `${provisional}${lateNote()} Checks may have stopped.`,
      failures > 0 ? 8 : SITE_PRIORITY.stale)
  }

  if (failures > 0) {
    return build('failing', `Failing ${failures}/${threshold}`, 'warn', true,
      `${error ?? 'The latest check failed'}. Not yet confirmed down: an outage needs ${threshold} consecutive failures.`)
  }

  if (site.status !== 'up') {
    return build('unknown', 'Unknown', 'idle', true, 'A check ran but the site has no established status yet.')
  }

  return build('up', 'Up', 'up', false, '')
}

const nameOf = (site) => String(site.name ?? '')
const compareText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/** Copied array ordered attention-first: priority, then name, then id. Does not mutate. */
export function sortSites(sites, now = Date.now()) {
  return sites
    .map((site) => ({ site, priority: siteState(site, now).priority }))
    .sort((a, b) =>
      a.priority - b.priority ||
      compareText(nameOf(a.site), nameOf(b.site)) ||
      compareText(String(a.site.id ?? ''), String(b.site.id ?? '')))
    .map(({ site }) => site)
}

/**
 * Aggregate counts for verdicts and filters.
 * { total, active, paused, counts: {key: n}, attentionCount, attention: [{id,name,key,label,tone,priority}],
 *   oldestCheckSeconds } where `attention` is ordered most urgent first and
 *   `oldestCheckSeconds` is the oldest newest-check age among active sites (null if none checked).
 */
export function summarizeSites(sites, now = Date.now()) {
  const counts = { down: 0, stale: 0, failing: 0, unknown: 0, up: 0, paused: 0 }
  const attention = []
  let oldestCheckSeconds = null
  for (const site of sites) {
    const state = siteState(site, now)
    counts[state.key] += 1
    if (state.attention) {
      attention.push({ id: site.id, name: nameOf(site), key: state.key, label: state.label, tone: state.tone, priority: state.priority })
    }
    if (state.key !== 'paused' && state.ageSeconds != null && (oldestCheckSeconds == null || state.ageSeconds > oldestCheckSeconds)) {
      oldestCheckSeconds = state.ageSeconds
    }
  }
  attention.sort((a, b) => a.priority - b.priority || compareText(a.name, b.name))
  return {
    total: sites.length,
    active: sites.length - counts.paused,
    paused: counts.paused,
    counts,
    attentionCount: attention.length,
    attention,
    oldestCheckSeconds,
  }
}

// ---------------------------------------------------------------------------
// Uptime windows and check history
// ---------------------------------------------------------------------------

/**
 * Basis of one uptime percentage. `windowKey` is '24h' or '7d'.
 * coverage: 'none' (no checks), 'unknown' (backend sent no sample metadata),
 *   'partial' (observation began after the window start), 'sparse' (gaps: fewer than 90% of
 *   expected checks), 'full'.
 * Returns { label, uptime, samples, expected, sinceMs, coverage }.
 */
export function uptimeWindow(site, windowKey, now = Date.now()) {
  const def = UPTIME_WINDOWS[windowKey]
  const uptimeRaw = site[def.uptimeKey]
  const uptime = uptimeRaw == null || !Number.isFinite(Number(uptimeRaw)) ? null : Number(uptimeRaw)
  const samplesRaw = site[def.samplesKey]
  const samples = samplesRaw == null || !Number.isFinite(Number(samplesRaw)) ? null : Number(samplesRaw)
  const sinceMs = toMs(site[def.firstKey])
  const interval = positive(site.interval_seconds, DEFAULT_SITE_INTERVAL_SECONDS)
  const expected = Math.round(def.seconds / interval)
  const base = { label: def.label, uptime, samples, expected, sinceMs }

  if (samples === 0 || (samples == null && uptime == null)) return { ...base, coverage: 'none' }
  if (samples == null) return { ...base, coverage: 'unknown' }
  const lateStartMs = now - def.seconds * 1000 + (SITE_STALE_INTERVALS * interval + SITE_STALE_GRACE_SECONDS) * 1000
  if (sinceMs != null && sinceMs > lateStartMs) return { ...base, coverage: 'partial' }
  if (samples < expected * SPARSE_RATIO) return { ...base, coverage: 'sparse' }
  return { ...base, coverage: 'full' }
}

/** Valid, time-ordered ticks only; malformed history rows are dropped rather than rendered as noise. */
export function normalizeChecks(ticks) {
  if (!Array.isArray(ticks)) return []
  return ticks
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      atMs: toMs(t.at),
      ok: t.ok === true,
      ms: t.ms == null || !Number.isFinite(Number(t.ms)) ? null : Number(t.ms),
    }))
}

/** { count, ok, failed, medianMs, maxMs, firstAtMs, lastAtMs } over normalized ticks. */
export function summarizeChecks(ticks) {
  const checks = normalizeChecks(ticks)
  const latencies = checks.filter((c) => c.ok && c.ms != null).map((c) => c.ms).sort((a, b) => a - b)
  const times = checks.map((c) => c.atMs).filter((t) => t != null)
  const mid = Math.floor(latencies.length / 2)
  const failed = checks.filter((c) => !c.ok).length
  return {
    count: checks.length,
    ok: checks.length - failed,
    failed,
    medianMs: latencies.length === 0 ? null : latencies.length % 2 ? latencies[mid] : Math.round((latencies[mid - 1] + latencies[mid]) / 2),
    maxMs: latencies.length === 0 ? null : latencies[latencies.length - 1],
    firstAtMs: times.length === 0 ? null : Math.min(...times),
    lastAtMs: times.length === 0 ? null : Math.max(...times),
  }
}

/** Plain-text reading of the check strip for assistive tech and visible summaries. */
export function describeChecks(ticks, now = Date.now()) {
  const s = summarizeChecks(ticks)
  if (s.count === 0) return 'No checks recorded yet.'
  const latency = s.medianMs == null ? '' : ` Median response ${s.medianMs} ms, slowest ${s.maxMs} ms.`
  const withDate = rangeNeedsDate(s.firstAtMs, s.lastAtMs, now)
  const at = (ms) => (withDate ? formatDateTime(ms) : formatTime(ms))
  const range = s.firstAtMs == null ? '' : ` From ${at(s.firstAtMs)} to ${at(s.lastAtMs)}.`
  return `Last ${s.count} ${plural(s.count, 'check')}, oldest first: ${s.ok} passed, ${s.failed} failed.${latency}${range}`
}

// ---------------------------------------------------------------------------
// Vercel accounts (deployment tracking), separate from URL availability
// ---------------------------------------------------------------------------

/**
 * Classify one account's deployment-tracking health. Precedence:
 *   disabled > invalid token > expired token > sync error > no first sync > stale poll >
 *   unverified token > expiring token > healthy
 *
 * - last_polled_at is the last *successful* sync, so it is judged against
 *   2 * poll_interval_seconds + 60 s. Cadence defaults to 300 s when not provided.
 * - token_expires_at null means expiry not reported (never "no expiry").
 * - These states say nothing about whether the monitored URLs are up.
 *
 * Returns { key, label, tone, attention, priority, summary, syncAgeSeconds, syncStaleAfterSeconds,
 *   pollIntervalSeconds, expiresInSeconds, expiryReported, tokenLabel }.
 */
export function accountState(account, now = Date.now()) {
  const pollIntervalSeconds = positive(account.poll_interval_seconds, DEFAULT_ACCOUNT_POLL_SECONDS)
  const syncStaleAfterSeconds = ACCOUNT_STALE_INTERVALS * pollIntervalSeconds + ACCOUNT_STALE_GRACE_SECONDS
  const syncedMs = toMs(account.last_polled_at)
  const syncAgeSeconds = ageSecondsOf(syncedMs, now)
  const expiresMs = toMs(account.token_expires_at)
  const expiresInSeconds = expiresMs == null ? null : Math.round((expiresMs - now) / 1000)
  const error = account.last_poll_error ? String(account.last_poll_error) : null
  const tokenStatus = account.token_status === 'valid' || account.token_status === 'invalid' ? account.token_status : 'unknown'

  const facts = {
    syncAgeSeconds,
    syncStaleAfterSeconds,
    pollIntervalSeconds,
    expiresInSeconds,
    expiryReported: expiresMs != null,
    tokenLabel: tokenStatus,
  }
  const build = (key, label, tone, attention, summary) =>
    ({ key, label, tone, attention, priority: ACCOUNT_PRIORITY[key], summary, ...facts })
  const lastSync = syncAgeSeconds == null ? 'No successful sync yet.' : `Last successful sync ${formatDuration(syncAgeSeconds)} ago.`

  if (!account.enabled) return build('disabled', 'Disabled', 'idle', false, 'Polling is turned off, so deployments are not being synced.')
  if (tokenStatus === 'invalid') {
    return build('invalid', 'Token invalid', 'down', true, 'Vercel rejected this token (expired, revoked or missing access). Deployment tracking is paused until it is replaced.')
  }
  if (expiresMs != null && expiresMs <= now) {
    return build('expired', 'Token expired', 'down', true, `This token expired on ${formatDate(expiresMs)}. Replace it to resume deployment tracking.`)
  }
  if (error) return build('error', 'Sync error', 'warn', true, `${error}. ${lastSync}`)
  if (syncedMs == null) return build('unsynced', 'Awaiting first sync', 'warn', true, 'No successful deployment sync has been recorded yet.')
  if (elapsedMsOf(syncedMs, now) > syncStaleAfterSeconds * 1000) {
    return build('stale', 'Sync stale', 'warn', true,
      `Last successful sync ${formatDuration(syncAgeSeconds)} ago; one is expected every ${formatInterval(pollIntervalSeconds)}.`)
  }
  if (tokenStatus !== 'valid') return build('unverified', 'Token unverified', 'warn', true, 'The token has not been confirmed valid.')
  if (expiresInSeconds != null && expiresInSeconds < TOKEN_EXPIRY_WARNING_DAYS * 86_400) {
    return build('expiring', 'Token expiring', 'warn', true,
      `Token expires ${formatDate(expiresMs)}, in ${formatDuration(expiresInSeconds)}.`)
  }
  return build('healthy', 'Healthy', 'up', false, `Synced ${formatDuration(syncAgeSeconds)} ago; one is expected every ${formatInterval(pollIntervalSeconds)}.`)
}

/** { total, attentionCount, attention: [{id,label,...state}] } most urgent first. */
export function summarizeAccounts(accounts, now = Date.now()) {
  const attention = accounts
    .map((account) => {
      const state = accountState(account, now)
      return { ...state, id: account.id, label: String(account.label ?? ''), stateLabel: state.label }
    })
    .filter((a) => a.attention)
    .sort((a, b) => a.priority - b.priority || compareText(a.label, b.label))
  return { total: accounts.length, attentionCount: attention.length, attention }
}
