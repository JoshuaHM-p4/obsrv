// Dashboard controller: session, loading, polling and announcements. No DOM access.
//
// createController({ client, view, ... }) is the test seam:
//   client     Supabase-like: auth.{onAuthStateChange,signInWithPassword,signOut,getUser} and
//              from(table).select().eq()/is()/order()/limit()/abortSignal()/maybeSingle() thenables
//              resolving to { data, error, status }.
//   view       { render(state), announce(message) }; both called synchronously, never awaited.
//   model      { siteState, accountState, sortSites } (defaults to ./model.js)
//   now        () => epoch ms; timers { setTimeout, clearTimeout, setInterval, clearInterval };
//   isVisible  () => boolean (hidden tabs defer polling); config overrides DEFAULTS below.
// All state changes flow through view.render(state) with a fresh state object.
import * as defaultModel from './model.js'

export const DEFAULTS = {
  refreshMs: 30_000, // fixed, including after failures
  requestTimeoutMs: 15_000,
  bootMs: 10_000,
  clockMs: 5_000, // local freshness clock; never fetches
  maxAnnouncements: 3,
}

export const SECTIONS = ['sites', 'incidents', 'deploys', 'accounts', 'alerts']

export const SITE_COLUMNS = [
  'id', 'name', 'url', 'enabled', 'status', 'status_changed_at', 'consecutive_failures', 'failing_since',
  'last_checked_at', 'last_status_code', 'last_latency_ms', 'last_error', 'account_label', 'vercel_project',
  'uptime_24h', 'uptime_7d', 'recent_checks', 'last_deploy_state', 'last_deploy_at', 'last_deploy_inspector_url',
  'interval_seconds', 'failure_threshold', 'account_id', 'checks_24h', 'checks_7d', 'first_check_24h', 'first_check_7d',
  'favicon_url',
].join(', ')

export const ACCOUNT_COLUMNS = [
  'id', 'label', 'enabled', 'last_polled_at', 'last_poll_error', 'token_status', 'token_expires_at', 'poll_interval_seconds',
].join(', ')

// Timer handles are intentionally opaque: browsers use numbers and Node uses objects.
/**
 * @typedef {{
 *   setTimeout: (callback: () => void, delay?: number) => unknown,
 *   clearTimeout: (handle: any) => void,
 *   setInterval: (callback: () => void, delay: number) => unknown,
 *   clearInterval: (handle: any) => void
 * }} DashboardTimers
 */
/** @type {DashboardTimers} */
const defaultTimers = {
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
  setInterval: (...a) => globalThis.setInterval(...a),
  clearInterval: (...a) => globalThis.clearInterval(...a),
}

/**
 * @typedef {{ kind: string, message: string, status?: number | null }} DashboardError
 * @typedef {{
 *   status: string,
 *   data: Array<Record<string, unknown>> | null,
 *   error: DashboardError | null,
 *   fetchedAt: number | null
 * }} DashboardSection
 */
/** @returns {Record<string, DashboardSection>} */
const freshSections = () => Object.fromEntries(SECTIONS.map((name) => [name, { status: 'idle', data: null, error: null, fetchedAt: null }]))

const freshRefresh = () => ({ busy: false, manual: false, failed: false, lastAttemptAt: null, lastSuccessAt: null })

const initialState = (now, filter = 'all') => ({
  screen: 'booting', // booting | signed-out | signing-out | board
  authError: null,
  login: { busy: false, error: null },
  access: 'checking', // checking | granted | denied | unverified
  accessError: null,
  filter, // all | attention
  sections: freshSections(), // each: { status: idle|loading|ready|error, data, error: {kind,message,status}|null, fetchedAt }
  refresh: freshRefresh(),
  now,
})

/** Sorted, filtered site list for the current state. `available` is false until sites have loaded. */
export function selectSites(state, model = defaultModel) {
  const data = state.sections.sites.data
  if (!data) return { available: false, all: [], visible: [], attentionCount: 0 }
  const all = model.sortSites(data, state.now)
  const needs = all.filter((s) => model.siteState(s, state.now).attention)
  return { available: true, all, visible: state.filter === 'attention' ? needs : all, attentionCount: needs.length }
}

class TimeoutError extends Error {}

/** Turn a PostgREST/auth/fetch failure into { kind, message, status } with a message fragment for "<thing> could not be …: <message>". */
export function classifyError(error, { timedOut = false, status } = {}) {
  const code = String(error?.code ?? '')
  const http = Number(error?.status ?? status ?? 0)
  const text = String(error?.message ?? error ?? '')
  let kind
  if (timedOut || error instanceof TimeoutError) kind = 'timeout'
  else if (http === 401 || code === 'PGRST301' || /\bjwt\b/i.test(text)) kind = 'auth'
  else if (http === 403 || code === '42501' || /permission denied/i.test(text)) kind = 'forbidden'
  else if (http === 429) kind = 'rate'
  else if (http >= 500) kind = 'server'
  else if (http === 0 && (!code || /fetch|network|abort|load failed/i.test(text))) kind = 'network'
  else kind = 'other'
  const message = {
    timeout: 'the request timed out',
    network: 'the network request failed',
    auth: 'the sign-in session is no longer valid',
    forbidden: 'permission was denied for this account',
    rate: 'the service is rate limiting requests',
    server: `the service reported an error (${http})`,
    other: text.slice(0, 200) || 'unknown error',
  }[kind]
  return { kind, message, status: http }
}

export function describeSignInError(error) {
  const text = String(error?.message ?? error ?? '')
  const code = String(error?.code ?? '')
  const status = Number(error?.status ?? 0)
  if (error instanceof TimeoutError) return 'Sign-in is taking too long. Check your connection and try again.'
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(text)) {
    return 'Email or password is incorrect. Check both and try again, or ask your administrator to reset your access.'
  }
  if (status === 429 || /rate.?limit/i.test(code) || /rate limit/i.test(text)) return 'Too many sign-in attempts. Wait a minute, then try again.'
  if (code === 'email_not_confirmed' || /not confirmed/i.test(text)) return 'This account is not confirmed yet. Ask your administrator to finish setting it up.'
  if (error?.name === 'AuthRetryableFetchError' || status === 0 || /fetch|network/i.test(text)) {
    return 'Could not reach the sign-in service. Check your connection and try again.'
  }
  return `Sign-in failed: ${text || 'unknown error'}. Try again, or ask your administrator for access.`
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

export function createController({ client, view, model = defaultModel, now = Date.now, timers = defaultTimers, isVisible = () => true, config = {} }) {
  const cfg = { ...DEFAULTS, ...config }
  let state = initialState(now())
  let userId = null
  let epoch = 0 // bumps whenever the signed-in user changes; every async result checks it
  let epochAbort = new AbortController()
  let inFlight = null
  let pollTimer = null
  let clockTimer = null
  let bootTimer = null
  let pollDeferred = false
  let loginSeq = 0
  let signOutPromise = null
  let notice = null // shown on the login form after a forced sign-out
  let verifying = false
  let unsubscribe = null
  let disposed = false
  let sitesBaselined = false
  const siteKeys = new Map()
  const accountKeys = new Map()

  const render = () => view.render(state)
  const announce = (messages) => {
    if (messages.length === 0) return
    const max = cfg.maxAnnouncements
    const shown = messages.length > max ? [...messages.slice(0, max), `${messages.length - max} more changes.`] : messages
    view.announce(shown.join(' '))
  }

  function resetBaselines() {
    siteKeys.clear()
    accountKeys.clear()
    sitesBaselined = false
  }

  /** Bounded wait for non-query promises (auth calls). */
  function bounded(promise, ms) {
    let id
    const timeout = new Promise((_, reject) => { id = timers.setTimeout(() => reject(new TimeoutError('timed out')), ms) })
    return Promise.race([promise, timeout]).finally(() => timers.clearTimeout(id))
  }

  /** Run one query with a timeout and cancellation on session change. Never rejects. */
  async function query(build) {
    const ac = new AbortController()
    const onEpoch = () => ac.abort()
    const sessionSignal = epochAbort.signal
    sessionSignal.addEventListener('abort', onEpoch, { once: true })
    let timedOut = false
    let id
    const guard = new Promise((_, reject) => {
      id = timers.setTimeout(() => { timedOut = true; ac.abort(); reject(new TimeoutError('timed out')) }, cfg.requestTimeoutMs)
      ac.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    guard.catch(() => {})
    try {
      const result = await Promise.race([Promise.resolve(build(ac.signal)), guard])
      if (timedOut) return { ok: false, error: classifyError(null, { timedOut }) }
      if (result?.error) return { ok: false, error: classifyError(result.error, { status: result.status }) }
      return { ok: true, data: result?.data ?? null }
    } catch (err) {
      return { ok: false, error: classifyError(err, { timedOut }) }
    } finally {
      timers.clearTimeout(id)
      sessionSignal.removeEventListener('abort', onEpoch)
    }
  }

  // --- session ------------------------------------------------------------------------------

  function handleSession(session) {
    if (disposed) return
    const next = session?.user?.id ?? null
    // Token refreshes, tab-focus revalidation and duplicate events keep the same user: do nothing.
    if (next === userId && state.screen !== 'booting') return
    timers.clearTimeout(bootTimer)
    epoch += 1
    epochAbort.abort()
    epochAbort = new AbortController()
    timers.clearTimeout(pollTimer)
    pollTimer = null
    pollDeferred = false
    inFlight = null
    resetBaselines()
    userId = next
    if (!next) {
      timers.clearInterval(clockTimer)
      clockTimer = null
      const login = { busy: state.login.busy, error: notice }
      notice = null
      state = { ...initialState(now()), screen: 'signed-out', login }
      render()
      return
    }
    state = { ...initialState(now(), state.filter), screen: 'board' }
    render()
    startClock()
    refresh()
  }

  function endSession(message) {
    signOut(message)
  }

  /** Ask the auth server whether the session is still valid after a data request reported an auth failure. */
  async function verifySession() {
    if (verifying || !userId) return
    verifying = true
    const mine = epoch
    try {
      const { data, error } = await bounded(client.auth.getUser(), cfg.requestTimeoutMs)
      if (mine !== epoch) return
      const gone = error ? [401, 403].includes(Number(error.status)) || error.name === 'AuthSessionMissingError' : !data?.user
      if (gone) endSession('Your session has ended. Sign in again.')
    } catch { /* network trouble: keep the session, polling will retry */ } finally {
      verifying = false
    }
  }

  async function signIn(email, password) {
    const address = String(email ?? '').trim()
    if (state.login.busy || userId || !address || !password) return { ok: false }
    const seq = ++loginSeq
    state = { ...state, login: { busy: true, error: null } }
    render()
    try {
      if (signOutPromise) await signOutPromise // never let a late sign-out revoke the new session
      if (seq !== loginSeq) return { ok: false }
      // The client's fetch aborts the actual request. Do not unlock a retry while an
      // uncancelled SDK call could still persist credentials and emit SIGNED_IN.
      const result = await client.auth.signInWithPassword({ email: address, password })
      if (seq !== loginSeq) return { ok: false }
      if (result.error) {
        state = { ...state, login: { busy: true, error: describeSignInError(result.error) } }
        return { ok: false }
      }
      handleSession(result.data?.session) // idempotent with the auth event that follows
      return { ok: true }
    } catch (err) {
      if (seq === loginSeq) state = { ...state, login: { busy: true, error: describeSignInError(err) } }
      return { ok: false }
    } finally {
      if (seq === loginSeq) {
        state = { ...state, login: { ...state.login, busy: false } }
        render()
      }
    }
  }

  function signOut(message = null) {
    if (signOutPromise) return signOutPromise
    if (!userId) return Promise.resolve()
    loginSeq += 1
    notice = message
    epoch += 1
    const mine = epoch
    epochAbort.abort()
    epochAbort = new AbortController()
    inFlight = null
    timers.clearTimeout(pollTimer)
    timers.clearInterval(clockTimer)
    pollTimer = clockTimer = null
    state = { ...state, screen: 'signing-out', authError: null, sections: freshSections(), refresh: freshRefresh() }
    render() // hide sensitive content without claiming that logout has completed
    const call = (async () => {
      try {
        const { error } = await client.auth.signOut({ scope: 'local' })
        if (error) throw error
        if (mine === epoch) handleSession(null) // SDK has now removed its persisted local session
      } catch {
        if (mine !== epoch) return
        notice = null
        state = { ...state, screen: 'board', authError: 'Could not sign out. Your session is still active. Check your connection and try Sign out again.' }
        render()
        startClock()
        refresh()
      }
    })()
    const done = call.finally(() => { if (signOutPromise === done) signOutPromise = null })
    signOutPromise = done
    return done
  }

  // --- loading ------------------------------------------------------------------------------

  function refresh({ manual = false } = {}) {
    if (!userId || state.screen !== 'board') return Promise.resolve(false)
    if (inFlight) return inFlight // never overlap polling, retries and manual refreshes
    timers.clearTimeout(pollTimer)
    pollTimer = null
    pollDeferred = false
    inFlight = runRefresh(epoch, userId, manual)
    return inFlight
  }

  function schedule() {
    timers.clearTimeout(pollTimer)
    pollTimer = timers.setTimeout(() => {
      pollTimer = null
      if (!isVisible()) { pollDeferred = true; return }
      refresh()
    }, cfg.refreshMs)
  }

  const queries = (uid) => ({
    membership: (signal) => client.from('monitor_operators').select('user_id').eq('user_id', uid).abortSignal(signal).maybeSingle(),
    sites: (signal) => client.from('site_overview').select(SITE_COLUMNS).order('name').abortSignal(signal),
    incidents: (signal) => client.from('incidents').select('id, site_id, started_at, resolved_at, cause')
      .order('started_at', { ascending: false }).limit(15).abortSignal(signal),
    deploys: (signal) => client.from('deployments')
      .select('id, account_id, project_name, state, branch, commit_message, created_at, inspector_url')
      .eq('target', 'production').order('created_at', { ascending: false }).limit(15).abortSignal(signal),
    accounts: (signal) => client.from('account_overview').select(ACCOUNT_COLUMNS).order('label').abortSignal(signal),
    alerts: (signal) => client.from('alerts').select('id, attempts, last_error').is('sent_at', null).order('id').abortSignal(signal),
  })

  async function runRefresh(myEpoch, uid, manual) {
    try {
      const started = now()
      const loading = {}
      for (const name of SECTIONS) {
        const s = state.sections[name]
        loading[name] = s.data == null && s.status !== 'error' ? { ...s, status: 'loading' } : s
      }
      state = { ...state, now: started, sections: loading, refresh: { ...state.refresh, busy: true, manual, lastAttemptAt: started } }
      render()

      const q = queries(uid)
      const [membership, ...rest] = await Promise.all([q.membership, ...SECTIONS.map((name) => q[name])].map(query))
      if (myEpoch !== epoch) return false
      const results = Object.fromEntries(SECTIONS.map((name, i) => [name, rest[i]]))
      const at = now()
      const messages = []

      // Operator membership distinguishes "not an operator" from "no monitors". RLS hides rows silently.
      let access = state.access
      let accessError = null
      if (membership.ok) access = membership.data ? 'granted' : 'denied'
      else if (access !== 'granted') { access = 'unverified'; accessError = membership.error }
      if (access === 'unverified' && results.sites.ok && results.sites.data?.length > 0) access = 'granted' // visible rows prove access

      if (access === 'denied') {
        resetBaselines()
        if (state.access !== 'denied') messages.push('This account is signed in but is not a monitor operator.')
        state = {
          ...state, now: at, access, accessError: null, sections: freshSections(),
          refresh: { ...freshRefresh(), lastAttemptAt: started, lastSuccessAt: at },
        }
        render()
        announce(messages)
        return true
      }

      const sections = {}
      for (const name of SECTIONS) {
        const r = results[name]
        const prev = state.sections[name]
        sections[name] = r.ok
          ? { status: 'ready', data: r.data ?? [], error: null, fetchedAt: at }
          : { ...prev, status: 'error', error: r.error }
      }
      const failed = !results.sites.ok || access === 'unverified'
      const wasFailed = state.refresh.failed
      const refreshState = {
        busy: false,
        manual: false,
        failed,
        lastAttemptAt: started,
        lastSuccessAt: failed ? state.refresh.lastSuccessAt : at,
      }
      state = { ...state, now: at, access, accessError, sections, refresh: refreshState }

      if (failed && !wasFailed) messages.push('Could not refresh monitor data. Retrying automatically.')
      else if (!failed && wasFailed) messages.push('Monitor data refreshed.')
      else if (manual) messages.push(failed ? 'Could not refresh monitor data.' : 'Monitor data refreshed.')
      messages.push(...evaluate(at))
      render()
      announce(messages)

      if (Object.values(results).some((r) => !r.ok && r.error.kind === 'auth') || (!membership.ok && membership.error.kind === 'auth')) verifySession()
      return !failed
    } catch (err) {
      // A render/model bug must not leave the dashboard stuck in "refreshing" or poison the poll loop.
      console.error('Dashboard refresh failed unexpectedly', err)
      if (myEpoch === epoch) {
        state = { ...state, refresh: { ...state.refresh, busy: false, manual: false, failed: true } }
        try { render() } catch { /* view is broken; the finally block still reschedules */ }
      }
      return false
    } finally {
      if (myEpoch === epoch) {
        inFlight = null
        schedule()
      }
    }
  }

  // --- derived transitions ------------------------------------------------------------------

  /** Compare current site/account classification with the last one seen; returns meaningful changes only. */
  function evaluate(at) {
    const messages = []
    const sites = state.sections.sites.data
    if (sites) {
      const seen = new Set()
      let attention = 0
      for (const site of sites) {
        const cur = model.siteState(site, at)
        const prev = siteKeys.get(site.id)
        seen.add(site.id)
        if (cur.attention) attention += 1
        if (sitesBaselined && prev && prev !== cur.key) {
          if (cur.key === 'down') messages.push(`${site.name} is down.`)
          else if (cur.key === 'stale') messages.push(`${site.name} has not been checked recently.`)
          else if (cur.key === 'up' && prev === 'down') messages.push(`${site.name} is back up.`)
          else if (cur.key === 'up' && prev === 'stale') messages.push(`${site.name} is being checked again.`)
        }
        siteKeys.set(site.id, cur.key)
      }
      for (const id of siteKeys.keys()) if (!seen.has(id)) siteKeys.delete(id)
      if (!sitesBaselined) {
        sitesBaselined = true
        if (attention > 0) messages.push(`${plural(attention, 'monitor needs', 'monitors need')} attention.`)
      }
    }
    const accounts = state.sections.accounts.data
    if (accounts) {
      const seen = new Set()
      for (const account of accounts) {
        const cur = model.accountState(account, at)
        const prev = accountKeys.get(account.id)
        seen.add(account.id)
        if (prev) {
          if (cur.attention && prev.key !== cur.key) messages.push(`${account.label}: ${cur.label}.`)
          else if (!cur.attention && prev.attention) messages.push(`${account.label} is healthy again.`)
        }
        accountKeys.set(account.id, { key: cur.key, attention: cur.attention })
      }
      for (const id of accountKeys.keys()) if (!seen.has(id)) accountKeys.delete(id)
    }
    return messages
  }

  /** Local clock: re-derives freshness from the cached rows. No network. */
  function tick() {
    if (!userId || disposed) return
    const at = now()
    state = { ...state, now: at }
    const messages = evaluate(at)
    render()
    announce(messages)
  }

  function startClock() {
    timers.clearInterval(clockTimer)
    clockTimer = timers.setInterval(() => { if (isVisible()) tick() }, cfg.clockMs)
  }

  function setFilter(filter) {
    if (!['all', 'attention'].includes(filter) || filter === state.filter) return
    state = { ...state, filter }
    render()
  }

  function handleVisibility() {
    if (!userId || !isVisible()) return
    tick()
    const age = state.refresh.lastAttemptAt == null ? Infinity : now() - state.refresh.lastAttemptAt
    if (!inFlight && (pollDeferred || age >= cfg.refreshMs)) refresh()
  }

  function handleOnline() {
    if (userId) refresh()
  }

  function start() {
    const { data } = client.auth.onAuthStateChange((_event, session) => {
      // Drop events queued before a newer login/logout action. Fetch abortion and the
      // single-flight sign-in guard prevent obsolete SDK requests from persisting a later session.
      const action = loginSeq
      timers.setTimeout(() => {
        if (action === loginSeq) handleSession(session)
      }, 0)
    })
    unsubscribe = () => data?.subscription?.unsubscribe()
    // INITIAL_SESSION normally arrives at once; never leave the page blank if storage/refresh hangs.
    bootTimer = timers.setTimeout(() => {
      if (state.screen !== 'booting') return
      state = { ...state, screen: 'signed-out', login: { busy: false, error: 'Could not restore your session in time. Sign in again.' } }
      render()
    }, cfg.bootMs)
    render()
  }

  function dispose() {
    disposed = true
    epochAbort.abort()
    for (const id of [bootTimer, pollTimer]) timers.clearTimeout(id)
    timers.clearInterval(clockTimer)
    unsubscribe?.()
  }

  return { start, dispose, refresh, signIn, signOut, setFilter, handleVisibility, handleOnline, getState: () => state }
}
