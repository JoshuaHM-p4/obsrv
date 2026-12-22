// Pure rendering: rows from the Data API in, HTML strings out.
// Classification lives in model.js; this file only words and marks up what the model decided.

import {
  accountDomId,
  accountState,
  describeChecks,
  formatDate,
  formatDateTime,
  formatDuration,
  formatInterval,
  formatTime,
  normalizeChecks,
  plural,
  rangeNeedsDate,
  siteDomId,
  siteState,
  summarizeAccounts,
  summarizeChecks,
  summarizeSites,
  toMs,
  uptimeWindow,
} from './model.js'

const TAPE_LENGTH = 40
const CHART_FULL_SCALE_MS = 2000
const VERDICT_NAME_LIMIT = 3
const SETUP_GUIDE_URL = 'https://github.com/JoshuaHM-p4/obsrv#setup'
const SIGN_IN_GUIDE_URL = 'https://github.com/JoshuaHM-p4/obsrv#6-dashboard'

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

/** Returns the normalized href for http(s) URLs, otherwise null. Never emit other schemes as links. */
export function safeHttpUrl(value) {
  if (typeof value !== 'string' || value === '') return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

function link(href, text, attrs = '') {
  const safe = safeHttpUrl(href)
  if (!safe) return escapeHtml(text)
  return `<a ${attrs} href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`
}

/** "5m ago". null -> "never"; an unparseable date -> "at an unknown time" (never NaN). */
export function ago(iso, now = Date.now()) {
  if (iso == null || iso === '') return 'never'
  const ms = toMs(iso)
  if (ms == null) return 'at an unknown time'
  return `${formatDuration(Math.max(0, (now - ms) / 1000))} ago`
}

/** Duration between two instants; `toIso` null means now. Unparseable start -> unknown. */
function span(fromIso, toIso, now = Date.now()) {
  const from = toMs(fromIso)
  const to = toIso == null ? now : toMs(toIso)
  if (from == null || to == null) return 'unknown time'
  return formatDuration(Math.max(0, (to - from) / 1000))
}

const pct = (value) => {
  const n = value == null ? NaN : Number(value)
  return Number.isFinite(n) ? `${n.toFixed(n === 100 ? 0 : 2)}%` : '–'
}

const count = (n) => Number(n).toLocaleString()

const unavailable = (what) => `<p class="empty" role="status">${escapeHtml(what)} could not be loaded.</p>`

/** A freshness-bearing time element; app can refresh its text from data-ago without refetching. */
function agoTime(iso, now, cls = 'ago') {
  const ms = toMs(iso)
  if (ms == null) return `<span class="${cls}">${iso == null || iso === '' ? 'Never' : escapeHtml(ago(iso, now))}</span>`
  return `<time class="${cls}" datetime="${escapeHtml(new Date(ms).toISOString())}" data-ago="${escapeHtml(new Date(ms).toISOString())}">${escapeHtml(ago(iso, now))}</time>`
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

const KEY_PHRASE = {
  down: (n) => `${n} down`,
  stale: (n) => `${n} not checked recently`,
  failing: (n) => `${n} failing checks`,
  unknown: (n) => `${n} without a status`,
  paused: (n) => `${n} paused`,
}

/** "Also: 1 stale, 2 paused." for every non-up state other than the headline one. */
function alsoNote(counts, headlineKey) {
  const parts = ['down', 'stale', 'failing', 'unknown', 'paused']
    .filter((key) => key !== headlineKey && counts[key] > 0)
    .map((key) => KEY_PHRASE[key](counts[key]))
  return parts.length ? ` Also: ${parts.join(', ')}.` : ''
}

function nameList(names) {
  const shown = names.slice(0, VERDICT_NAME_LIMIT).join(', ')
  return names.length > VERDICT_NAME_LIMIT ? `${shown} and ${names.length - VERDICT_NAME_LIMIT} more` : shown
}

function downDetail(site, now) {
  const state = siteState(site, now)
  const sinceMs = toMs(site.failing_since) ?? toMs(site.status_changed_at)
  const since = sinceMs == null ? '' : ` (since ${formatDuration((now - sinceMs) / 1000)} ago)`
  if (state.stale) return `${site.name}: last known down${since}; last check ${formatDuration(state.ageSeconds)} ago`
  return `${site.name}: ${site.last_error ?? 'failing'}${since}`
}

/**
 * Honest page verdict. `up` tone only when every enabled site has a recent passing check.
 * Order of concern: down > stale > failing > unknown > paused-only/empty > all up.
 * Returns { tone, headline, detail, attentionCount, attention, counts } where `attention`
 * lists {id,name,key,label} most urgent first so callers can link to site rows.
 */
export function renderVerdict(sites, now = Date.now()) {
  if (!Array.isArray(sites)) {
    return {
      tone: 'idle',
      headline: 'Site status unavailable',
      detail: 'The site list could not be loaded, so no status can be reported.',
      attentionCount: 0,
      attention: [],
      counts: null,
    }
  }
  const summary = summarizeSites(sites, now)
  const { counts, active, paused, attention, attentionCount } = summary
  const noun = plural(active, 'site')
  const result = (tone, headline, detail) => ({ tone, headline, detail, attentionCount, attention, counts })

  if (summary.total === 0) {
    return result('idle', 'No sites configured', 'Nothing is being checked. Add a production URL by following the setup guide.')
  }
  if (active === 0) {
    return result('idle', 'Monitoring paused',
      `${summary.total === 1 ? 'The only site is' : `All ${summary.total} sites are`} paused. Nothing is being checked until one is resumed.`)
  }

  const namesWith = (key) => sites.filter((s) => siteState(s, now).key === key)

  if (counts.down > 0) {
    const down = namesWith('down')
    const shown = down.slice(0, VERDICT_NAME_LIMIT).map((s) => downDetail(s, now)).join(' · ')
    const more = down.length > VERDICT_NAME_LIMIT ? ` · and ${down.length - VERDICT_NAME_LIMIT} more` : ''
    return result('down', `${counts.down} of ${active} ${noun} down`, `${shown}${more}.${alsoNote(counts, 'down')}`)
  }

  if (counts.stale > 0) {
    return result('warn', `${counts.stale} of ${active} ${noun} not checked recently`,
      `${nameList(namesWith('stale').map((s) => s.name))}: newest check is overdue, so the status shown is last known.${alsoNote(counts, 'stale')}`)
  }

  if (counts.failing > 0) {
    const failing = namesWith('failing')
    const first = siteState(failing[0], now)
    const detail = failing.length === 1
      ? `${failing[0].name} failed ${first.failures} of ${first.threshold} checks. Down is confirmed after ${first.threshold} in a row.`
      : `${nameList(failing.map((s) => s.name))} failed their latest check. Not yet confirmed down.`
    return result('warn', `${counts.failing} of ${active} ${noun} failing checks`, `${detail}${alsoNote(counts, 'failing')}`)
  }

  if (counts.unknown > 0) {
    const up = counts.up > 0 ? ` ${counts.up} ${plural(counts.up, 'other is', 'others are')} up.` : ''
    return result('idle', `${counts.unknown} of ${active} ${noun} without a status`,
      `${nameList(namesWith('unknown').map((s) => s.name))}: no status yet.${up}${alsoNote(counts, 'unknown')}`)
  }

  const passed = summary.oldestCheckSeconds == null
    ? 'Recent checks passed.'
    : `Recent checks passed; oldest ${formatDuration(summary.oldestCheckSeconds)} ago.`
  if (paused > 0) {
    return result('up', `${active} active ${noun} up`, `${passed} ${paused} paused, not checked.`)
  }
  return result('up', `All ${active} ${noun} up`, passed)
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

function tape(site) {
  const checks = normalizeChecks(site.recent_checks).slice(-TAPE_LENGTH)
  const pad = Array.from({ length: TAPE_LENGTH - checks.length }, () => '<i class="tick tick-empty"></i>')
  const marks = checks.map((t) => {
    // Height encodes latency (2 s fills the strip); failures always fill it.
    const h = t.ok ? Math.round(18 + 82 * Math.min(1, (t.ms ?? 0) / CHART_FULL_SCALE_MS)) : 100
    const label = `${formatTime(t.atMs)} · ${t.ok ? (t.ms == null ? 'passed' : `${t.ms} ms`) : 'failed'}`
    return `<i class="tick ${t.ok ? 'tick-ok' : 'tick-fail'}" style="--h:${h}%" title="${escapeHtml(label)}"></i>`
  })
  // Decorative: the visible summary text and the check table carry the same information.
  return `<div class="tape" aria-hidden="true">${pad.join('')}${marks.join('')}</div>`
}

/** Short instant for chart endpoints: time of day today, otherwise date and time. */
function shortInstant(ms, now) {
  if (ms == null) return 'unknown time'
  const d = new Date(ms)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`
}

/** Chart endpoints always carry dates when the range crosses days or is not from today. */
function endpointInstant(ms, withDate) {
  if (ms == null) return 'unknown time'
  const d = new Date(ms)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return withDate ? `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}` : time
}

/** Chart, its text reading, endpoints and scale, plus the accessible table of the same checks. */
function historyBlock(site, now) {
  const checks = normalizeChecks(site.recent_checks).slice(-TAPE_LENGTH)
  const key = escapeHtml(site.id)
  if (checks.length === 0) {
    return `<div class="site-history"><p class="site-chart-summary">No checks recorded yet.</p></div>`
  }
  const summary = summarizeChecks(checks.map((c) => ({ at: c.atMs, ok: c.ok, ms: c.ms })))
  const withDate = rangeNeedsDate(summary.firstAtMs, summary.lastAtMs, now)
  const rows = [...checks].reverse().map((c) => `
          <tr class="${c.ok ? 'check-ok' : 'check-fail'}">
            <td>${escapeHtml(shortInstant(c.atMs, now))}</td>
            <td>${c.ok ? 'Passed' : 'Failed'}</td>
            <td>${c.ms == null ? (c.ok ? 'Not recorded' : 'No response') : `${escapeHtml(c.ms)} ms`}</td>
          </tr>`).join('')
  return `<div class="site-history">
        ${tape(site)}
        <p class="site-chart-endpoints"><span>${escapeHtml(endpointInstant(summary.firstAtMs, withDate))}</span><span>${escapeHtml(endpointInstant(summary.lastAtMs, withDate))}</span></p>
        <p class="site-chart-summary">${escapeHtml(describeChecks(checks.map((c) => ({ at: c.atMs, ok: c.ok, ms: c.ms })), now))}</p>
        <p class="site-chart-scale muted">Bar height is response time: a full bar is ${CHART_FULL_SCALE_MS / 1000} s or slower. Red bars are failed checks.</p>
        <details class="site-checks" data-details-key="site:${key}:checks">
          <summary data-focus-key="site:${key}:checks">Recent checks as a table (${checks.length})</summary>
          <div class="site-table-wrap" role="region" aria-label="Recent checks, newest first" tabindex="0">
            <table class="site-check-table">
              <caption>Newest first, in your local time zone. A date is shown for any day other than today.</caption>
              <thead><tr><th scope="col">Checked</th><th scope="col">Result</th><th scope="col">Response</th></tr></thead>
              <tbody>${rows}
              </tbody>
            </table>
          </div>
        </details>
      </div>`
}

const DEPLOY_TONE = { READY: 'up', ERROR: 'down', BUILDING: 'warn', QUEUED: 'warn', INITIALIZING: 'warn', CANCELED: 'idle' }

/** One uptime figure: share of passed checks in the window, with the sample size behind it. */
function uptimeStat(site, windowKey, now) {
  const w = uptimeWindow(site, windowKey, now)
  const checks = w.samples == null ? '' : `${count(w.samples)} ${plural(w.samples, 'check')}`
  const expected = w.samples == null ? 0 : Math.min(100, Math.round((w.samples / w.expected) * 100))
  let basis
  switch (w.coverage) {
    case 'none': basis = 'No checks in this window'; break
    case 'unknown': basis = 'Number of checks not reported'; break
    case 'partial': basis = `${checks}, only since ${formatDate(w.sinceMs)}`; break
    case 'sparse': basis = `${checks}, about ${expected}% of the ~${count(w.expected)} expected`; break
    default: basis = `${checks}, about ${expected}% of expected`
  }
  const value = w.coverage === 'none' ? 'No samples' : w.uptime == null ? 'Not reported' : pct(w.uptime)
  return `<div class="uptime-${w.coverage}"><dt>Passed checks, last ${w.label}</dt><dd>${value}<small class="coverage">${escapeHtml(basis)}</small></dd></div>`
}

/** Account lookup for deploy-sync context; optional because sites render without accounts. */
function accountIndex(accounts, now) {
  const byId = new Map()
  const byLabel = new Map()
  if (Array.isArray(accounts)) {
    for (const a of accounts) {
      const entry = { account: a, state: accountState(a, now) }
      byId.set(a.id, entry)
      byLabel.set(a.label, entry)
    }
  }
  return (site) => byId.get(site.account_id) ?? byLabel.get(site.account_label) ?? null
}

/** Value for the "Last production deploy" term, so it is never mistaken for live-site health. */
function deployLine(site, entry, now, focusKey) {
  const linked = site.account_id != null || Boolean(site.account_label)
  const sync = entry?.state.attention
    ? ` <span class="muted">Deploy data may be outdated. Account status: ${escapeHtml(entry.state.label)}.</span>`
    : ''
  if (site.last_deploy_state) {
    const state = String(site.last_deploy_state)
    const chip = `chip chip-${DEPLOY_TONE[state] ?? 'idle'}`
    const when = ago(site.last_deploy_at, now)
    const body = safeHttpUrl(site.last_deploy_inspector_url)
      ? link(site.last_deploy_inspector_url, `${state.toLowerCase()} · ${when}`, `class="${chip}" data-focus-key="${escapeHtml(focusKey)}"`)
      : `<span class="${chip}">${escapeHtml(state.toLowerCase())} · ${escapeHtml(when)}</span>`
    return `${body}${sync}`
  }
  if (!linked) return '<span class="muted">Not linked. This site is monitored by URL only.</span>'
  if (!site.vercel_project) return '<span class="muted">Account linked, but no Vercel project is set, so deploys are not tracked.</span>'
  const project = escapeHtml(site.vercel_project)
  switch (entry?.state.key) {
    case 'unsynced': return `<span class="muted">Pending: the account has not completed its first sync.</span>`
    case 'disabled': return '<span class="muted">Not tracked: polling is disabled for this account.</span>'
    case 'healthy':
    case 'expiring': return `<span class="muted">No production deploy seen yet for ${project}.</span>`
    case undefined: return `<span class="muted">No deploy seen yet for ${project}; account sync status is unavailable.</span>`
    default: return `<span class="muted">Unavailable. Account status: ${escapeHtml(entry.state.label)}.</span>`
  }
}

/**
 * Site rows in the order given (callers sort with sortSites). Each row carries a stable id
 * (`site-<id>`), data-site-id and data-state; interactive controls carry data-focus-key.
 * `options.accounts` (account_overview rows) lets the deploy line say whether a missing or old
 * deploy is a sync problem.
 */
export function renderSites(sites, now = Date.now(), options = {}) {
  if (!Array.isArray(sites)) return unavailable('Sites')
  if (sites.length === 0) {
    return `<p class="empty">No sites are being monitored.</p>
      <p class="empty">Operators add production URLs by following the ${link(SETUP_GUIDE_URL, 'setup guide', 'data-focus-key="help:setup"')}. If you expected to see sites, check that your account is an operator in the ${link(SIGN_IN_GUIDE_URL, 'dashboard sign-in guide', 'data-focus-key="help:sign-in"')}.</p>
      <details class="setup-hint"><summary>SQL example for operators</summary>
        <p><code>insert into public.sites (name, url) values ('Name', 'https://example.com');</code> Once added and enabled, a site is checked on its configured interval.</p>
      </details>`
  }
  const accountFor = accountIndex(options.accounts, now)
  return sites.map((s) => {
    const state = siteState(s, now)
    const id = escapeHtml(s.id)
    const domId = escapeHtml(siteDomId(s.id))
    const urlText = String(s.url ?? '').replace(/^https?:\/\//, '')
    const url = safeHttpUrl(s.url)
      ? link(s.url, urlText, `class="url" data-focus-key="site:${id}:url"`)
      : `<span class="url">${escapeHtml(urlText || 'no URL')}</span>`
    const statusSince = s.status_changed_at && (s.status === 'up' || s.status === 'down')
      ? `${state.stale || s.status === 'unknown' ? 'Last known ' : ''}${s.status} for ${span(s.status_changed_at, null, now)}`
      : ''
    const account = s.account_label
      ? `${escapeHtml(s.account_label)}${s.vercel_project ? ` / ${escapeHtml(s.vercel_project)}` : ''}`
      : ''
    const cadence = `Every ${escapeHtml(formatInterval(state.intervalSeconds))}; outage confirmed after ${state.threshold} consecutive ${plural(state.threshold, 'failure')}`
    const basis = state.summary || 'The latest check passed.'
    const siteUrl = safeHttpUrl(s.url)
    const favicon = safeHttpUrl(s.favicon_url) ?? (siteUrl ? new URL('/favicon.ico', new URL(siteUrl).origin).href : null)
    const initial = escapeHtml(Array.from(String(s.name || '?'))[0].toUpperCase())
    return `
      <article class="site site-${state.key} site-tone-${state.tone}" id="${domId}" data-site-id="${id}" data-state="${state.key}" aria-labelledby="${domId}-name">
        <header class="site-summary">
          <span class="site-icon" aria-hidden="true">
            <span>${initial}</span>
            ${favicon ? `<img data-site-favicon src="${escapeHtml(favicon)}" alt="" width="24" height="24" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}
          </span>
          <div class="site-title">
            <h3 id="${domId}-name">${escapeHtml(s.name)}</h3>
            ${url}
          </div>
          <span class="site-status status-word">${escapeHtml(state.label)}</span>
        </header>
        <dl class="site-facts">
          <div class="site-freshness check-age check-age-${state.stale ? 'stale' : 'fresh'}"><dt>Last check</dt><dd>${agoTime(s.last_checked_at, now)}</dd></div>
          <div class="site-latency"><dt>Latency</dt><dd>${s.last_latency_ms == null ? (s.last_checked_at == null ? 'Not checked' : 'No result') : `${escapeHtml(s.last_latency_ms)} ms`}</dd></div>
        </dl>
        ${state.attention ? `<p class="site-problem site-problem-${state.tone}">${escapeHtml(state.summary)}</p>` : ''}
        <details class="site-details" id="${escapeHtml(`site-details-${s.id}`)}" data-details-key="site:${id}:details">
          <summary data-focus-key="site:${id}:details">Details</summary>
          <div class="site-detail-body">
            <p class="site-basis">${escapeHtml(basis)}${statusSince ? ` ${escapeHtml(statusSince)}.` : ''}${state.key === 'paused' ? ' Figures below are the last recorded values.' : ''}</p>
            ${historyBlock(s, now)}
            <dl class="site-stats">
              ${uptimeStat(s, '24h', now)}
              ${uptimeStat(s, '7d', now)}
            </dl>
            <p class="site-uptime-note muted">Share of checks that passed, not time-weighted. Check counts show how much data is behind each figure.</p>
            <dl class="site-meta">
              <div><dt>Monitoring</dt><dd>${cadence}</dd></div>
              ${account ? `<div><dt>Vercel account</dt><dd>${account}</dd></div>` : ''}
              <div><dt>Last production deploy</dt><dd>${deployLine(s, accountFor(s), now, `site:${s.id}:deploy`)}</dd></div>
            </dl>
          </div>
        </details>
      </article>`
  }).join('')
}

// ---------------------------------------------------------------------------
// Incidents, deploys
// ---------------------------------------------------------------------------

export function renderIncidents(incidents, siteNames, now = Date.now()) {
  if (!Array.isArray(incidents)) return unavailable('Incidents')
  if (incidents.length === 0) return '<p class="empty">No incidents recorded.</p>'
  return `<ol class="log">${incidents.map((i) => {
    const startMs = toMs(i.started_at)
    const duration = i.resolved_at ? `down ${span(i.started_at, i.resolved_at, now)}` : `ongoing, ${span(i.started_at, null, now)}`
    return `
    <li class="${i.resolved_at ? '' : 'log-open'}">
      ${startMs == null
        ? '<span class="muted">unknown start</span>'
        : `<time datetime="${escapeHtml(new Date(startMs).toISOString())}">${escapeHtml(formatDateTime(startMs))}</time>`}
      <strong>${escapeHtml(siteNames?.get(i.site_id) ?? `Site ${i.site_id}`)}</strong>
      <span>${escapeHtml(duration)}</span>
      <span class="muted">${escapeHtml(i.cause ?? '')}</span>
    </li>`
  }).join('')}</ol>`
}

export function renderDeploys(deploys, accountLabels, now = Date.now()) {
  if (!Array.isArray(deploys)) return unavailable('Production deploys')
  if (deploys.length === 0) {
    return `<p class="empty">No production deploys seen yet. Deploys appear once a Vercel account is connected and synced.</p>
      <p class="empty">Operators connect an account by following the ${link(SETUP_GUIDE_URL, 'setup guide', 'data-focus-key="help:setup-deploys"')}, then set the site's Vercel account and project.</p>
      <details class="setup-hint"><summary>SQL example for operators</summary>
        <p><code>select monitor_private.add_vercel_account('label', 'token');</code></p>
      </details>`
  }
  return `<ol class="log">${deploys.map((d) => {
    const state = String(d.state ?? 'unknown')
    const chip = `chip chip-${DEPLOY_TONE[state] ?? 'idle'}`
    const stateEl = safeHttpUrl(d.inspector_url)
      ? link(d.inspector_url, state.toLowerCase(), `class="${chip}" data-focus-key="deploy:${escapeHtml(d.id)}"`)
      : `<span class="${chip}">${escapeHtml(state.toLowerCase())}</span>`
    const message = d.commit_message ? String(d.commit_message).split('\n')[0] : ''
    return `
    <li>
      ${agoTime(d.created_at, now, 'ago')}
      <strong>${escapeHtml(d.project_name)}</strong>
      ${stateEl}
      <span class="muted">${escapeHtml(accountLabels?.get(d.account_id) ?? '')}${d.branch ? ` · ${escapeHtml(d.branch)}` : ''}${message ? ` · ${escapeHtml(message)}` : ''}</span>
    </li>`
  }).join('')}</ol>`
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export function renderAccounts(accounts, now = Date.now()) {
  if (!Array.isArray(accounts)) return unavailable('Vercel accounts')
  if (accounts.length === 0) {
    return `<p class="empty">No Vercel accounts connected. Sites are still checked by URL; an account adds production deploys.</p>
      <p class="empty">Operators connect one by following the ${link(SETUP_GUIDE_URL, 'setup guide', 'data-focus-key="help:setup-accounts"')}.</p>
      <details class="setup-hint"><summary>SQL example for operators</summary>
        <p><code>select monitor_private.add_vercel_account('label', 'token');</code></p>
      </details>`
  }
  return `<ol class="log">${accounts.map((a) => {
    const state = accountState(a, now)
    const token = a.enabled ? `Token ${state.tokenLabel}` : `Polling is off. Last known token status: ${state.tokenLabel}`
    const expiry = state.expiryReported
      ? `expires ${formatDate(toMs(a.token_expires_at))}`
      : 'expiry date not reported'
    const sync = state.syncAgeSeconds == null
      ? 'no successful sync yet'
      : `last successful sync ${formatDuration(state.syncAgeSeconds)} ago`
    const id = escapeHtml(a.id)
    return `
    <li id="${escapeHtml(accountDomId(a.id))}" class="account account-${state.key}" data-account-id="${id}" data-state="${state.key}">
      <strong>${escapeHtml(a.label)}</strong>
      <span class="chip chip-${state.tone}">${escapeHtml(state.label)}</span>
      <span class="muted">${escapeHtml(token)} · ${escapeHtml(expiry)}</span>
      <span class="muted">Deploy sync: ${escapeHtml(sync)} · every ${escapeHtml(formatInterval(state.pollIntervalSeconds))}</span>
      ${state.attention ? `<span class="${state.tone === 'down' ? 'error' : 'muted'}">${escapeHtml(state.summary)}</span>` : ''}
    </li>`
  }).join('')}</ol>`
}

/**
 * Compact deployment-tracking warning, or '' when every account is fine. This is about
 * Vercel account sync/token health only; URL uptime is reported by the verdict and site rows.
 */
export function renderMonitoringHealth(accounts, now = Date.now()) {
  if (!Array.isArray(accounts)) return ''
  const { attention } = summarizeAccounts(accounts, now)
  if (attention.length === 0) return ''
  return `<strong>Deployment tracking needs attention.</strong> Site uptime checks are separate and keep running.
    <ul class="health-list">${attention.map((a) => `
      <li><a href="#${escapeHtml(accountDomId(a.id))}" data-focus-key="health:account:${escapeHtml(a.id)}">${escapeHtml(a.label)}</a> (${escapeHtml(a.stateLabel)}): ${escapeHtml(a.summary)}</li>`).join('')}</ul>`
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export function renderUndelivered(alerts) {
  if (!Array.isArray(alerts)) return ''
  const failed = alerts.filter((a) => a.attempts > 0)
  if (failed.length === 0) return ''
  return `<strong>${failed.length} ${failed.length === 1 ? 'alert has' : 'alerts have'} not reached your phone.</strong>
    Latest error: ${escapeHtml(failed[failed.length - 1].last_error ?? 'unknown')}. Check the Telegram/Discord secrets of the monitor-tick function.`
}
