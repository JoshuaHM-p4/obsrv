import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountState, siteState, sortSites } from '../dashboard/model.js'
import {
  renderAccounts,
  renderMonitoringHealth,
  renderSites,
  renderUndelivered,
  renderVerdict,
} from '../dashboard/render.js'

const NOW = Date.parse('2026-12-22T12:00:00.000Z')
const DAY = 86_400_000
const atAge = (milliseconds: number) => new Date(NOW - milliseconds).toISOString()

function site(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'Public website',
    url: 'https://example.test/',
    enabled: true,
    status: 'up',
    interval_seconds: 60,
    failure_threshold: 3,
    consecutive_failures: 0,
    last_checked_at: atAge(10_000),
    last_latency_ms: 180,
    last_error: null,
    failing_since: null,
    status_changed_at: atAge(60_000),
    uptime_24h: 100,
    uptime_7d: 100,
    checks_24h: 120,
    checks_7d: 120,
    first_check_24h: atAge(120 * 60_000),
    first_check_7d: atAge(120 * 60_000),
    recent_checks: [],
    account_id: null,
    account_label: null,
    vercel_project: null,
    last_deploy_state: null,
    last_deploy_at: null,
    last_deploy_inspector_url: null,
    ...overrides,
  }
}

function account(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    label: 'Production integration',
    enabled: true,
    token_status: 'valid',
    token_expires_at: new Date(NOW + 30 * DAY).toISOString(),
    poll_interval_seconds: 300,
    last_polled_at: atAge(10_000),
    last_poll_error: null,
    ...overrides,
  }
}

// Assert user-readable content rather than CSS classes or exact prose.
function text(html: string) {
  return html.replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim()
}

function assertNotAllUp(rows: Record<string, unknown>[]) {
  const verdict = renderVerdict(rows, NOW)
  assert.notEqual(verdict.tone, 'up')
  assert.doesNotMatch(verdict.headline, /\ball\b.*\bup\b/i)
  return verdict
}

function hrefs(html: string) {
  return [...html.matchAll(/\bhref\s*=\s*(["'])(.*?)\1/gi)].map((match) => text(match[2]))
}

test('F1: probe freshness uses the configured cadence and a strict 30-second grace boundary', () => {
  for (const cadence of [60, 120, 900]) {
    const boundary = (2 * cadence + 30) * 1000
    const fresh = site({ interval_seconds: cadence, last_checked_at: atAge(boundary) })
    assert.equal(siteState(fresh, NOW).key, 'up')
    assert.equal(siteState(fresh, NOW + 1).key, 'stale')
    assert.equal(siteState(site({ ...fresh, last_checked_at: atAge(boundary - 1) }), NOW).key, 'up')
    assert.match(siteState(fresh, NOW + 1).label, /stale|overdue|delayed/i)
    assert.equal(siteState(fresh, NOW + 1).attention, true)
  }
})

test('F1: confirmed outages remain non-green when their probes are also overdue', () => {
  const row = site({ status: 'down', consecutive_failures: 5, failure_threshold: 5, last_checked_at: atAge(DAY), last_error: 'HTTP 503' })
  const state = siteState(row, NOW)
  // Either documented precedence is safe, provided stale evidence cannot hide the outage.
  assert.ok(['down', 'stale'].includes(state.key))
  assert.notEqual(state.tone, 'up')
  assert.equal(state.attention, true)
  assertNotAllUp([row])
  const output = text(renderSites([row], NOW))
  assert.match(output, /down|outage/i)
  assert.match(output, /stale|overdue|delayed/i)
  assert.match(output, /HTTP 503/)
})

test('F2: unknown, never-checked, and invalid check timestamps cannot become healthy', () => {
  for (const overrides of [
    { status: 'unknown' },
    { status: 'up', last_checked_at: null },
    { status: 'up', last_checked_at: undefined },
    { status: 'up', last_checked_at: 'not-a-date' },
    { status: undefined },
  ]) {
    const row = site(overrides)
    const state = siteState(row, NOW)
    assert.equal(state.key, 'unknown')
    assert.notEqual(state.tone, 'up')
    assertNotAllUp([row])
  }
})

test('F3: provisional failures expose the configured count and error, not a healthy label', () => {
  const row = site({ failure_threshold: 5, consecutive_failures: 4, last_error: 'Connection timed out' })
  const state = siteState(row, NOW)
  assert.equal(state.key, 'failing')
  assert.equal(state.attention, true)
  assert.notEqual(state.tone, 'up')
  assert.match(state.label, /fail/i)
  assert.match(state.label, /4\s*(?:\/|of)\s*5/i)
  const output = text(renderSites([row], NOW))
  assert.match(output, /4\s*(?:\/|of)\s*5/i)
  assert.match(output, /Connection timed out/)
  assertNotAllUp([row])
  assert.equal(siteState(site({ failure_threshold: 5, consecutive_failures: 5, status: 'down' }), NOW).key, 'down')
  assert.equal(siteState(site({ failure_threshold: 5, consecutive_failures: 0 }), NOW).key, 'up')
})

test('F23: paused state takes precedence over missing probes, errors, and a stored outage', () => {
  for (const overrides of [
    { last_checked_at: null },
    { status: 'down', consecutive_failures: 9, last_checked_at: atAge(DAY), last_error: 'Old outage' },
  ]) {
    const row = site({ ...overrides, enabled: false })
    assert.equal(siteState(row, NOW).key, 'paused')
    assert.equal(siteState(row, NOW).attention, false)
    assert.match(text(renderSites([row], NOW)), /paused/i)
  }
})

test('F1/F2/F3/F23: a mixed collection never claims every monitor is up', () => {
  for (const problematic of [
    site({ id: 2, status: 'unknown', last_checked_at: null }),
    site({ id: 2, last_checked_at: atAge(DAY) }),
    site({ id: 2, consecutive_failures: 1 }),
    site({ id: 2, status: 'down', consecutive_failures: 3 }),
  ]) {
    const verdict = assertNotAllUp([site(), problematic])
    assert.equal(verdict.attentionCount, siteState(problematic, NOW).attention ? 1 : 0)
  }
  const partlyPaused = renderVerdict([site(), site({ id: 2, enabled: false })], NOW)
  assert.doesNotMatch(partlyPaused.headline, /\ball\b.*\bup\b/i)
  assert.match(`${partlyPaused.headline} ${partlyPaused.detail}`, /\b1\b[^.]*paused|paused[^.]*\b1\b/i)
  assert.equal(partlyPaused.attentionCount, 0)
  const healthy = renderVerdict([site(), site({ id: 2 })], NOW)
  assert.equal(healthy.tone, 'up')
  assert.match(healthy.headline, /\ball\b.*\bup\b/i)
  assert.equal(healthy.attentionCount, 0)
})

test('F23: empty configuration and paused monitoring have distinct verdicts', () => {
  const empty = assertNotAllUp([])
  const paused = assertNotAllUp([site({ enabled: false }), site({ id: 2, enabled: false })])
  assert.notEqual(paused.headline, empty.headline)
  assert.match(`${paused.headline} ${paused.detail}`, /paused/i)
  assert.doesNotMatch(paused.headline, /no sites|no monitors/i)
  assert.equal(paused.attentionCount, 0)
})

test('attention sorting is copied, stable, and alphabetical within equal states', () => {
  const rows = [
    site({ id: 1, name: 'Zebra healthy' }),
    site({ id: 2, name: 'Zulu failure', consecutive_failures: 1 }),
    site({ id: 3, name: 'Alpha failure', consecutive_failures: 1 }),
    site({ id: 4, name: 'Alpha failure', consecutive_failures: 1 }),
    site({ id: 5, name: 'Alpha healthy' }),
  ]
  for (const row of rows) Object.freeze(row)
  Object.freeze(rows)
  const sorted = sortSites(rows, NOW)
  assert.notStrictEqual(sorted, rows)
  assert.deepEqual(sorted.map((row: { id: number }) => row.id), [3, 4, 2, 5, 1])
  assert.deepEqual(rows.map((row: { id: number }) => row.id), [1, 2, 3, 4, 5])
  for (const row of sorted) assert.ok(rows.includes(row))
  assert.deepEqual(sortSites([], NOW), [])
})

test('attention sorting groups every impaired monitor ahead of healthy and paused monitors', () => {
  const rows = [
    site({ id: 1, name: 'A healthy' }),
    site({ id: 2, name: 'A paused', enabled: false }),
    site({ id: 3, name: 'Z down', status: 'down', consecutive_failures: 3 }),
    site({ id: 4, name: 'Z stale', last_checked_at: atAge(DAY) }),
    site({ id: 5, name: 'Z unknown', status: 'unknown', last_checked_at: null }),
    site({ id: 6, name: 'Z failing', consecutive_failures: 1 }),
  ]
  const sorted = sortSites(rows, NOW)
  assert.deepEqual(sorted.slice(0, 4).map((row: { id: number }) => row.id).sort(), [3, 4, 5, 6])
  assert.ok(sorted.slice(0, 4).every((row: Record<string, unknown>) => siteState(row, NOW).attention))
  assert.ok(sorted.slice(4).every((row: Record<string, unknown>) => !siteState(row, NOW).attention))
})

test('attention sorting ages evidence with the injected clock', () => {
  const rows = [site({ id: 1, name: 'Alpha', last_checked_at: atAge(1_000) }), site({ id: 2, name: 'Zulu', last_checked_at: atAge(150_000) })]
  assert.deepEqual(sortSites(rows, NOW).map((row: { id: number }) => row.id), [1, 2])
  assert.deepEqual(sortSites(rows, NOW + 1).map((row: { id: number }) => row.id), [2, 1])
})

test('F18: a valid token does not mask stale polling, including the exact configured boundary', () => {
  const healthy = accountState(account(), NOW)
  assert.equal(healthy.attention, false)
  for (const cadence of [60, 300, 900]) {
    const row = account({ poll_interval_seconds: cadence, last_polled_at: atAge((2 * cadence + 60) * 1000) })
    assert.equal(accountState(row, NOW).key, healthy.key)
    const stale = accountState(row, NOW + 1)
    assert.notEqual(stale.key, healthy.key)
    assert.equal(stale.attention, true)
    assert.notEqual(stale.tone, 'up')
    assert.match(stale.label, /stale|overdue|delayed/i)
    assert.match(text(renderAccounts([row], NOW + 1)), /stale|overdue|delayed/i)
    assert.match(text(renderMonitoringHealth([row], NOW + 1)), /stale|overdue|delayed/i)
  }
})

test('F18: first sync, rejected token, sync error, expiry and disabled accounts are distinct', () => {
  const cases = [
    { row: account({ last_polled_at: null }), label: /await|pending|first|not.*sync|never/i },
    { row: account({ token_status: 'invalid' }), label: /invalid|reject|unauthor|token.*fail/i },
    { row: account({ last_poll_error: 'Provider returned HTTP 502' }), label: /error|fail/i },
    { row: account({ token_expires_at: new Date(NOW + DAY).toISOString() }), label: /expir/i },
    { row: account({ token_expires_at: new Date(NOW - 1).toISOString() }), label: /expir/i },
  ]
  const healthy = accountState(account(), NOW)
  for (const { row, label } of cases) {
    const state = accountState(row, NOW)
    assert.notEqual(state.key, healthy.key)
    assert.equal(state.attention, true)
    assert.notEqual(state.tone, 'up')
    assert.match(state.label, label)
    assert.match(text(renderAccounts([row], NOW)), label)
    assert.match(text(renderMonitoringHealth([row], NOW)), /Production integration/)
  }
  const disabled = account({ enabled: false, token_status: 'invalid', last_poll_error: 'Old failure', last_polled_at: null })
  assert.equal(accountState(disabled, NOW).attention, false)
  assert.match(accountState(disabled, NOW).label, /disabled|paused/i)
  assert.match(text(renderAccounts([disabled], NOW)), /disabled|paused/i)
  assert.equal(renderMonitoringHealth([disabled], NOW).trim(), '')
})

test('partial token metadata never asserts that the token has no expiry', () => {
  for (const expiry of [null, undefined]) {
    const output = text(renderAccounts([account({ token_expires_at: expiry })], NOW))
    assert.doesNotMatch(output, /no expir|never expir|does not expir|non-expir/i)
    assert.match(output, /(?:expir|metadata).*(?:unknown|unavailable|not reported|not provided|not supplied)|(?:unknown|unavailable|not reported|not provided|not supplied).*(?:expir|metadata)/i)
  }
  const unknown = accountState(account({ token_status: 'unknown', token_expires_at: null }), NOW)
  assert.notEqual(unknown.key, accountState(account(), NOW).key)
  assert.notEqual(unknown.tone, 'up')
})

test('integration impairment is independent of live-site availability', () => {
  const live = site({ account_id: 1, account_label: 'Production integration' })
  for (const overrides of [
    { token_status: 'invalid' },
    { token_expires_at: new Date(NOW + DAY).toISOString() },
    { last_poll_error: 'Deploy sync rejected' },
    { last_polled_at: atAge(DAY) },
  ]) {
    const broken = account(overrides)
    assert.equal(siteState(live, NOW).key, 'up')
    assert.equal(renderVerdict([live], NOW).tone, 'up')
    assert.equal(accountState(broken, NOW).attention, true)
    assert.match(text(renderMonitoringHealth([broken], NOW)), /Production integration/)
  }
  assert.equal(renderMonitoringHealth([], NOW).trim(), '')
  assert.equal(renderMonitoringHealth([account()], NOW).trim(), '')
})

test('monitoring warning identifies impaired accounts without flagging healthy or disabled accounts', () => {
  const output = text(renderMonitoringHealth([
    account({ id: 1, label: 'Healthy account' }),
    account({ id: 2, label: 'Broken account', last_poll_error: 'Provider unavailable' }),
    account({ id: 3, label: 'Disabled account', enabled: false, token_status: 'invalid' }),
  ], NOW))
  assert.match(output, /Broken account/)
  assert.doesNotMatch(output, /Healthy account|Disabled account/)
  assert.match(output, /sync|integration|poll|monitoring/i)
})

test('uptime-only coverage differs from pending and failed deployment synchronization', () => {
  const standalone = text(renderSites([site()], NOW))
  assert.match(standalone, /uptime.only|not connected|not linked|no .*integration|deployment.*not configured|monitored by URL only/i)
  assert.doesNotMatch(standalone, /no deploy data/i)
  const connected = text(renderSites([site({ account_id: 1, account_label: 'Production integration', vercel_project: 'public-web' })], NOW))
  assert.doesNotMatch(connected, /uptime.only/i)
  assert.match(connected, /await|pending|first.*deploy|no.*(?:production )?deploy|not.*sync|account status unavailable/i)
  const pending = text(renderAccounts([account({ last_polled_at: null })], NOW))
  const failed = text(renderAccounts([account({ last_poll_error: 'Provider returned HTTP 502' })], NOW))
  assert.match(pending, /await|pending|first|not.*sync|never/i)
  assert.match(failed, /Provider returned HTTP 502/)
  assert.match(failed, /error|fail/i)
})

test('site deployment context distinguishes first sync from failed sync without changing live status', () => {
  const live = site({ account_id: 1, account_label: 'Production integration', vercel_project: 'public-web' })
  const pending = text(renderSites([live], NOW, {
    accounts: [account({ last_polled_at: null })],
  }))
  const failed = text(renderSites([live], NOW, {
    accounts: [account({ last_poll_error: 'Provider returned HTTP 502' })],
  }))
  assert.match(pending, /await|pending|first|not.*sync|never/i)
  assert.match(failed, /sync.*(?:error|fail)|(?:error|fail).*sync/i)
  assert.notEqual(pending, failed)
  assert.doesNotMatch(pending, /uptime.only/i)
  assert.doesNotMatch(failed, /uptime.only/i)
  assert.equal(siteState(live, NOW).key, 'up')
  assert.equal(renderVerdict([live], NOW).tone, 'up')
})

test('existing deployment data remains explicitly outdated when its account stops syncing', () => {
  const live = site({
    account_id: 1, account_label: 'Production integration', vercel_project: 'public-web',
    last_deploy_state: 'READY', last_deploy_at: atAge(DAY),
    last_deploy_inspector_url: 'https://vercel.test/deploy/123',
  })
  for (const overrides of [
    { last_polled_at: atAge(DAY) },
    { last_poll_error: 'Provider returned HTTP 502' },
    { token_status: 'invalid' },
  ]) {
    const output = text(renderSites([live], NOW, { accounts: [account(overrides)] }))
    assert.match(output, /(?:last|latest).*production deploy|production deployment/i)
    assert.match(output, /outdated|stale|overdue|may.*old|not.*current/i)
    assert.match(output, /sync|token|poll/i)
    assert.equal(siteState(live, NOW).key, 'up')
  }
})

test('unknown uptime and latency remain unavailable rather than zero', () => {
  const output = text(renderSites([site({
    status: 'unknown', last_checked_at: null, last_latency_ms: null,
    uptime_24h: null, uptime_7d: null, checks_24h: 0, checks_7d: 0,
    first_check_24h: null, first_check_7d: null,
  })], NOW))
  assert.doesNotMatch(output, /\b0(?:\.0+)?\s*%/)
  assert.doesNotMatch(output, /\b0\s*ms\b/)
  assert.match(output, /unknown|await|pending|no checks|no samples|not.*check/i)
})

test('reported zero uptime is real data, not treated as missing', () => {
  const output = text(renderSites([site({ uptime_24h: 0, uptime_7d: 0 })], NOW))
  assert.match(output, /\b0(?:\.0+)?\s*%/)
})

test('site investigation details start collapsed and chart evidence is readable without hover', () => {
  const html = renderSites([site({ recent_checks: [
    { at: atAge(70_000), ok: true, ms: 180 },
    { at: atAge(10_000), ok: false, ms: null },
  ] })], NOW)
  assert.match(html, /<details\b/i)
  assert.doesNotMatch(html, /<details\b[^>]*\sopen(?:\s|=|>)/i)
  const summaries = [...html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi)]
  assert.ok(summaries.some((match) => text(match[1]).length > 0), 'Details need a readable summary')
  // Actual text/table evidence is required: hover-only title attributes do not count.
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
  assert.ok(tables.some((match) => /180\s*(?:ms)?/.test(text(match[1])) && /fail/i.test(text(match[1]))), 'Check history needs readable latency and failure evidence')
  assert.match(text(html), /check|probe|history/i)
})

test('site and integration renderers escape untrusted visible data', () => {
  const hostile = '<img src=x onerror="alert(1)"> & operator'
  const row = site({ name: hostile, account_label: hostile, vercel_project: hostile, consecutive_failures: 1, last_error: hostile })
  for (const html of [
    renderSites([row], NOW),
    renderAccounts([account({ label: hostile, last_poll_error: hostile })], NOW),
    renderMonitoringHealth([account({ label: hostile, last_poll_error: hostile })], NOW),
    renderUndelivered([{ id: 1, attempts: 1, last_error: hostile }]),
  ]) {
    assert.doesNotMatch(html, /<img\b[^>]*\sonerror\s*=/i)
    assert.match(html, /&lt;img\b/)
    assert.ok(text(html).includes(hostile), 'Escaping should preserve readable operator data')
  }
})

test('site and deployment destinations accept only HTTP(S), never executable or relative URLs', () => {
  for (const unsafe of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', '//evil.test/path', '/relative', ' JAVASCRIPT:alert(1)']) {
    const html = renderSites([site({ url: unsafe, last_deploy_state: 'READY', last_deploy_at: atAge(60_000), last_deploy_inspector_url: unsafe })], NOW)
    const links = hrefs(html)
    assert.ok(links.every((url) => /^https?:\/\//i.test(url)), `Non-HTTP link rendered for ${unsafe}`)
    assert.ok(!links.includes(unsafe))
  }
  for (const scheme of ['https', 'http']) {
    const url = `${scheme}://example.test/path?a=1&b=2`
    const inspector = `${scheme}://vercel.test/deploy/123`
    const html = renderSites([site({ url, last_deploy_state: 'ERROR', last_deploy_at: atAge(60_000), last_deploy_inspector_url: inspector })], NOW)
    assert.ok(hrefs(html).includes(url))
    assert.ok(hrefs(html).includes(inspector))
    assert.match(text(html), /(?:last|latest).*production deploy|production deployment/i)
    assert.equal(siteState(site({ last_deploy_state: 'ERROR' }), NOW).key, 'up')
  }
})

test('URL attribute escaping cannot inject an event handler', () => {
  const url = 'https://example.test/" onmouseover="alert(1)'
  const html = renderSites([site({ url })], NOW)
  assert.doesNotMatch(html, /<a\b[^>]*["']\s+onmouseover\s*=/i)
  for (const href of hrefs(html)) assert.match(href, /^https?:\/\//i)
})

test('site favicons use an explicit HTTP(S) icon or the site origin, with safe initials', () => {
  const custom = renderSites([site({ favicon_url: 'https://assets.example.test/brand.svg?a=1&b=2', name: '<Hostile>' })], NOW)
  assert.match(custom, /src="https:\/\/assets\.example\.test\/brand\.svg\?a=1&amp;b=2"/)
  assert.match(custom, /referrerpolicy="no-referrer"/)
  assert.match(custom, /aria-hidden="true"/)
  assert.match(custom, /&lt;<\/span>/)
  const defaultIcon = renderSites([site({ url: 'https://example.test/health?token=private', favicon_url: null })], NOW)
  assert.match(defaultIcon, /src="https:\/\/example\.test\/favicon\.ico"/)
  assert.doesNotMatch(defaultIcon, /src="[^"]*private/)
  for (const unsafe of ['javascript:alert(1)', 'data:image/svg+xml,<svg/>', '//evil.test/icon.png', '/relative.png']) {
    const html = renderSites([site({ favicon_url: unsafe })], NOW)
    assert.match(html, /src="https:\/\/example\.test\/favicon\.ico"/)
    assert.doesNotMatch(html, /src="(?:javascript:|data:|\/\/evil)/i)
  }
  assert.doesNotMatch(renderSites([site({ url: 'javascript:alert(1)', favicon_url: null })], NOW), /<img\b/)
  const hostile = renderSites([site({ favicon_url: 'https://assets.example.test/" onerror="alert(1)' })], NOW)
  assert.doesNotMatch(hostile, /<img\b[^>]*["']\s+onerror\s*=/i)
})

test('delivery warning distinguishes queued attempts from failed delivery', () => {
  assert.equal(renderUndelivered([]).trim(), '')
  assert.equal(renderUndelivered([{ id: 1, attempts: 0, last_error: null }]).trim(), '')
  const output = text(renderUndelivered([
    { id: 1, attempts: 0, last_error: null },
    { id: 2, attempts: 1, last_error: 'Remote delivery rejected' },
    { id: 3, attempts: 3, last_error: 'Remote delivery timed out' },
  ]))
  assert.match(output, /\b2\s+alerts?\b/i)
  assert.match(output, /not.*reach|undeliver|delivery.*fail|not.*deliver/i)
  assert.match(output, /Remote delivery timed out/)
})
