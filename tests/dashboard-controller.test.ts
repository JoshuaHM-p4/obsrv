import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createController, selectSites } from '../dashboard/controller.js'
import { renderVerdict } from '../dashboard/render.js'

const NOW = Date.parse('2026-12-22T12:00:00.000Z')

interface ServiceError {
  message: string
  status?: number
  code?: string
  name?: string
}
interface QueryResult {
  data: unknown
  error: ServiceError | null
  status?: number
}
interface Session { user: { id: string } }
interface AuthResult {
  data: { session?: Session | null; user?: { id: string } | null } | null
  error: ServiceError | null
}
interface Snapshot {
  screen: string
  access: string
  login: { busy: boolean; error: string | null }
  sections: Record<string, { status: string; data: unknown[] | null; error: { kind: string } | null; fetchedAt: number | null }>
  refresh: { busy: boolean; failed: boolean; lastSuccessAt: number | null }
  now: number
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

// Drain only the finite promise chains created by the fake client and controller.
// No wall-clock sleep, real timers, or network are involved.
async function drainMicrotasks() {
  for (let turn = 0; turn < 24; turn += 1) await Promise.resolve()
}

class Clock {
  time = NOW
  nextId = 0
  jobs = new Map<number, { at: number; repeat: number | null; callback: () => void }>()

  timers = {
    setTimeout: (callback: () => void, delay = 0) => this.add(callback, delay, null),
    clearTimeout: (id: number | null | undefined) => { if (id != null) this.jobs.delete(id) },
    setInterval: (callback: () => void, delay: number) => this.add(callback, delay, delay),
    clearInterval: (id: number | null | undefined) => { if (id != null) this.jobs.delete(id) },
  }

  add(callback: () => void, delay: number, repeat: number | null) {
    const id = ++this.nextId
    this.jobs.set(id, { at: this.time + delay, repeat, callback })
    return id
  }

  async advance(milliseconds: number) {
    const end = this.time + milliseconds
    for (;;) {
      const next = [...this.jobs.entries()]
        .filter(([, job]) => job.at <= end)
        .sort(([aId, a], [bId, b]) => a.at - b.at || aId - bId)[0]
      if (!next) break
      const [id, job] = next
      this.time = job.at
      if (job.repeat == null) this.jobs.delete(id)
      else job.at += job.repeat
      job.callback()
      await drainMicrotasks()
    }
    this.time = end
    await drainMicrotasks()
  }
}

class Query implements PromiseLike<QueryResult> {
  table: string
  result: Promise<QueryResult>
  signal: AbortSignal | null = null
  filters: [string, unknown][] = []

  constructor(table: string, result: QueryResult | Promise<QueryResult>) {
    this.table = table
    this.result = Promise.resolve(result)
  }

  select(..._args: unknown[]) { return this }
  order(..._args: unknown[]) { return this }
  limit(..._args: unknown[]) { return this }
  is(column: string, value: unknown) { this.filters.push([column, value]); return this }
  eq(column: string, value: unknown) { this.filters.push([column, value]); return this }
  maybeSingle() { return this }
  abortSignal(signal: AbortSignal) { this.signal = signal; return this }

  then<TResult1 = QueryResult, TResult2 = never>(
    fulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    rejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ) {
    return this.result.then(fulfilled, rejected)
  }
}

function healthySite(overrides: Record<string, unknown> = {}) {
  return {
    id: 1, name: 'Public website', url: 'https://example.test/', enabled: true,
    status: 'up', consecutive_failures: 0, interval_seconds: 60, failure_threshold: 3,
    last_checked_at: new Date(NOW).toISOString(), last_error: null,
    ...overrides,
  }
}

function harness(config: Record<string, number> = {}) {
  const clock = new Clock()
  const requests: Query[] = []
  const announcements: string[] = []
  const snapshots: Snapshot[] = []
  const providers = new Map<string, () => QueryResult | Promise<QueryResult>>()
  providers.set('monitor_operators', () => ({ data: { user_id: 'operator-a' }, error: null }))
  providers.set('site_overview', () => ({ data: [healthySite()], error: null }))
  let authListener: ((event: string, session: Session | null) => void) | null = null
  const signIns: { email: string; password: string }[] = []
  const signOuts: unknown[] = []
  let getUserCalls = 0
  let unsubscribed = false
  let visible = true
  const authResponses = {
    signIn: (): Promise<AuthResult> => Promise.resolve({ data: { session: { user: { id: 'operator-a' } } }, error: null }),
    signOut: (): Promise<AuthResult> => Promise.resolve({ data: null, error: null }),
    getUser: (): Promise<AuthResult> => Promise.resolve({ data: { user: { id: 'operator-a' } }, error: null }),
  }
  const client = {
    from(table: string) {
      const query = new Query(table, providers.get(table)?.() ?? { data: [], error: null })
      requests.push(query)
      return query
    },
    auth: {
      onAuthStateChange(callback: (event: string, session: Session | null) => void) {
        authListener = callback
        return { data: { subscription: { unsubscribe() { unsubscribed = true; authListener = null } } } }
      },
      signInWithPassword(credentials: { email: string; password: string }) {
        signIns.push(credentials)
        return authResponses.signIn()
      },
      signOut(options?: unknown) { signOuts.push(options); return authResponses.signOut() },
      getUser() { getUserCalls += 1; return authResponses.getUser() },
    },
  }
  const controller = createController({
    client,
    view: {
      render(state: Snapshot) { snapshots.push(structuredClone(state)) },
      announce(message: string) { announcements.push(message) },
    },
    now: () => clock.time,
    timers: clock.timers,
    isVisible: () => visible,
    config,
  })
  controller.start()
  function emitSession(id: string | null) {
    assert.ok(authListener)
    authListener(id == null ? 'SIGNED_OUT' : 'SIGNED_IN', id == null ? null : { user: { id } })
  }
  return {
    controller, clock, providers, requests, announcements, snapshots, authResponses, signIns, signOuts,
    get getUserCalls() { return getUserCalls },
    get unsubscribed() { return unsubscribed },
    setVisible(value: boolean) { visible = value },
    calls(table: string) { return requests.filter((request) => request.table === table).length },
    emitSession,
    async session(id: string | null = 'operator-a') {
      emitSession(id)
      await clock.advance(0)
    },
  }
}

test('deployment history failure does not discard successfully loaded site availability', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  h.providers.set('deployments', () => ({ data: null, error: { message: 'Deploy history unavailable', status: 503 }, status: 503 }))
  await h.session()
  const state = h.controller.getState()
  assert.equal(state.sections.sites.status, 'ready')
  assert.equal(state.sections.sites.data?.[0].name, 'Public website')
  assert.equal(state.sections.deploys.status, 'error')
  assert.equal(state.sections.deploys.data, null)
  assert.equal(state.sections.accounts.status, 'ready')
  assert.equal(selectSites(state).available, true)
  assert.equal(state.refresh.failed, false)
  assert.equal(renderVerdict(state.sections.sites.data, h.clock.time).tone, 'up')
})

test('an initial site failure is unavailable, never an empty successful or all-up result', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  h.providers.set('site_overview', () => ({ data: null, error: { message: 'Service unavailable', status: 503 } }))
  await h.session()
  const state = h.controller.getState()
  assert.equal(state.sections.sites.status, 'error')
  assert.equal(state.sections.sites.data, null)
  assert.equal(selectSites(state).available, false)
  assert.equal(state.refresh.failed, true)
  assert.equal(state.refresh.lastSuccessAt, null)
  assert.notEqual(renderVerdict(state.sections.sites.data, h.clock.time).tone, 'up')
  assert.equal(state.sections.incidents.status, 'ready')
})

test('a later site fetch failure retains evidence and its original fetch time, then recovers', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session()
  const before = h.controller.getState().sections.sites
  await h.clock.advance(5_000)
  h.providers.set('site_overview', () => ({ data: null, error: { message: 'Network unavailable' } }))
  assert.equal(await h.controller.refresh({ manual: true }), false)
  const retained = h.controller.getState().sections.sites
  assert.equal(retained.status, 'error')
  assert.deepEqual(retained.data, before.data)
  assert.equal(retained.fetchedAt, before.fetchedAt)
  assert.equal(h.controller.getState().refresh.lastSuccessAt, NOW)
  h.providers.set('site_overview', () => ({ data: [healthySite({ name: 'Recovered website' })], error: null }))
  assert.equal(await h.controller.refresh({ manual: true }), true)
  const recovered = h.controller.getState()
  assert.equal(recovered.sections.sites.status, 'ready')
  assert.equal(recovered.sections.sites.error, null)
  assert.equal(recovered.sections.sites.data?.[0].name, 'Recovered website')
  assert.equal(recovered.sections.sites.fetchedAt, NOW + 5_000)
  assert.equal(recovered.refresh.failed, false)
})

test('operator denial differs from an authorized account with no monitors', async (t) => {
  const denied = harness()
  const empty = harness()
  t.after(() => { denied.controller.dispose(); empty.controller.dispose() })
  denied.providers.set('monitor_operators', () => ({ data: null, error: null }))
  denied.providers.set('site_overview', () => ({ data: [], error: null }))
  empty.providers.set('site_overview', () => ({ data: [], error: null }))
  await denied.session()
  await empty.session()
  const noAccess = denied.controller.getState()
  assert.equal(noAccess.screen, 'board')
  assert.equal(noAccess.access, 'denied')
  assert.equal(noAccess.sections.sites.data, null)
  assert.equal(selectSites(noAccess).available, false)
  assert.match(denied.announcements.join(' '), /not.*operator|access.*denied|operator.*access/i)
  const authorized = empty.controller.getState()
  assert.equal(authorized.access, 'granted')
  assert.equal(authorized.sections.sites.status, 'ready')
  assert.deepEqual(authorized.sections.sites.data, [])
  assert.equal(selectSites(authorized).available, true)
})

test('manual refresh joins polling in flight and does not create duplicate requests', async (t) => {
  const h = harness({ requestTimeoutMs: 120_000 })
  t.after(() => h.controller.dispose())
  await h.session()
  const pending = deferred<QueryResult>()
  h.providers.set('site_overview', () => pending.promise)
  await h.clock.advance(30_000)
  assert.equal(h.calls('site_overview'), 2)
  assert.equal(h.controller.getState().refresh.busy, true)
  const refreshes = Array.from({ length: 10 }, () => h.controller.refresh({ manual: true }))
  await drainMicrotasks()
  assert.equal(h.calls('site_overview'), 2)
  pending.resolve({ data: [healthySite({ name: 'Polled result' })], error: null })
  assert.ok((await Promise.all(refreshes)).every(Boolean))
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'Polled result')
  assert.equal(h.controller.getState().refresh.busy, false)

  const manualPending = deferred<QueryResult>()
  h.providers.set('site_overview', () => manualPending.promise)
  const manual = h.controller.refresh({ manual: true })
  await h.clock.advance(30_000)
  assert.equal(h.calls('site_overview'), 3, 'Scheduled polling must not overlap the manual request')
  assert.equal(h.controller.getState().refresh.busy, true)
  manualPending.resolve({ data: [healthySite({ name: 'Manual result' })], error: null })
  assert.equal(await manual, true)
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'Manual result')
})

test('ten concurrent sign-in submissions issue one auth request and release busy state', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session(null)
  const pending = deferred<AuthResult>()
  h.authResponses.signIn = () => pending.promise
  const submissions = Array.from({ length: 10 }, () => h.controller.signIn(' operator@example.test ', 'test-password'))
  assert.equal(h.signIns.length, 1)
  assert.equal(h.signIns[0].email, 'operator@example.test')
  assert.equal(h.controller.getState().login.busy, true)
  pending.resolve({ data: { session: null }, error: { message: 'Invalid login credentials', code: 'invalid_credentials' } })
  assert.ok((await Promise.all(submissions)).every((result) => result.ok === false))
  assert.equal(h.controller.getState().login.busy, false)
  assert.match(h.controller.getState().login.error ?? '', /email|password|credential/i)
  h.authResponses.signIn = () => Promise.resolve({ data: { session: { user: { id: 'operator-a' } } }, error: null })
  assert.equal((await h.controller.signIn('operator@example.test', 'correct-password')).ok, true)
  await drainMicrotasks()
  assert.equal(h.signIns.length, 2)
  assert.equal(h.controller.getState().screen, 'board')
  assert.equal(h.controller.getState().login.busy, false)
})

test('sign-in stays busy beyond 20 seconds until the SDK actually rejects, then permits retry', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session(null)
  const stalled = deferred<AuthResult>()
  h.authResponses.signIn = () => stalled.promise
  const first = h.controller.signIn('operator@example.test', 'test-password')
  let settled = false
  first.then(() => { settled = true })
  await h.clock.advance(25_000)
  assert.equal(settled, false, 'A controller timer must not report an SDK request as finished')
  assert.equal(h.controller.getState().login.busy, true)
  assert.equal(h.controller.getState().login.error, null)
  const retries = await Promise.all(Array.from({ length: 10 }, () =>
    h.controller.signIn('operator-b@example.test', 'another-password')))
  assert.ok(retries.every((result) => result.ok === false))
  assert.equal(h.signIns.length, 1, 'Pending SDK authentication must prevent overlapping retries')
  assert.equal(h.controller.getState().screen, 'signed-out')

  stalled.reject(Object.assign(new Error('Network request aborted'), { name: 'AuthRetryableFetchError' }))
  assert.equal((await first).ok, false)
  assert.equal(h.controller.getState().login.busy, false)
  assert.match(h.controller.getState().login.error ?? '', /network|connection|reach|retry|try again/i)
  h.authResponses.signIn = () => Promise.resolve({
    data: { session: { user: { id: 'operator-b' } } }, error: null,
  })
  h.providers.set('monitor_operators', () => ({ data: { user_id: 'operator-b' }, error: null }))
  h.providers.set('site_overview', () => ({ data: [healthySite({ name: 'Retry session site' })], error: null }))
  assert.equal((await h.controller.signIn('operator-b@example.test', 'correct-password')).ok, true)
  await drainMicrotasks()
  assert.equal(h.signIns.length, 2)
  assert.equal(h.controller.getState().screen, 'board')
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'Retry session site')
  assert.equal(h.controller.getState().login.error, null)
  assert.equal(h.controller.getState().login.busy, false)
})

test('logout clears cached rows immediately but completes only after SDK success', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session()
  const late = deferred<QueryResult>()
  const remoteLogout = deferred<AuthResult>()
  h.providers.set('site_overview', () => late.promise)
  h.authResponses.signOut = () => remoteLogout.promise
  const refresh = h.controller.refresh()
  await drainMicrotasks()
  const snapshotStart = h.snapshots.length
  const logout = h.controller.signOut()
  let completed = false
  logout.then(() => { completed = true })
  assert.equal(h.controller.getState().screen, 'signing-out')
  for (const section of Object.values(h.controller.getState().sections)) assert.equal(section.data, null)
  assert.equal(h.requests.filter((request) => request.table === 'site_overview').at(-1)?.signal?.aborted, true)
  late.resolve({ data: [healthySite({ name: 'Sensitive old response' })], error: null })
  await refresh
  const requests = h.requests.length
  await h.clock.advance(25_000)
  assert.equal(completed, false)
  assert.equal(h.controller.getState().screen, 'signing-out')
  assert.equal(h.requests.length, requests, 'Pending logout must not repopulate sensitive rows')
  assert.equal((await h.controller.signIn('other@example.test', 'other-password')).ok, false)
  assert.equal(h.signIns.length, 0)
  for (const snapshot of h.snapshots.slice(snapshotStart)) {
    assert.equal(snapshot.screen, 'signing-out')
    for (const section of Object.values(snapshot.sections)) assert.equal(section.data, null)
  }

  remoteLogout.resolve({ data: null, error: null })
  await logout
  await drainMicrotasks()
  assert.equal(h.controller.getState().screen, 'signed-out')
  for (const section of Object.values(h.controller.getState().sections)) assert.equal(section.data, null)
  await h.clock.advance(60_000)
  assert.equal(h.requests.length, requests, 'A signed-out controller must not poll')
})

test('failed SDK logout reports still signed in and permits a successful logout retry', async (t) => {
  for (const failure of ['returned error', 'rejected promise']) {
    await t.test(failure, async (t) => {
      const h = harness()
      t.after(() => h.controller.dispose())
      await h.session()
      const failedLogout = deferred<AuthResult>()
      h.authResponses.signOut = () => failedLogout.promise
      const first = h.controller.signOut()
      assert.equal(h.controller.getState().screen, 'signing-out')
      if (failure === 'returned error') {
        failedLogout.resolve({ data: null, error: { message: 'Could not remove local session', status: 503 } })
      } else {
        failedLogout.reject(new Error('Local session storage unavailable'))
      }
      await first
      await drainMicrotasks()
      const state = h.controller.getState()
      assert.equal(state.screen, 'board')
      assert.match(state.authError ?? '', /still\s+(?:signed[ -]?in|active)/i)
      assert.equal((await h.controller.signIn('other@example.test', 'other-password')).ok, false)
      assert.equal(h.signIns.length, 0, 'Failed logout must retain the authenticated session')
      assert.equal(h.snapshots.some((snapshot) => snapshot.screen === 'signed-out'), false)

      const successfulLogout = deferred<AuthResult>()
      h.authResponses.signOut = () => successfulLogout.promise
      const retry = h.controller.signOut()
      assert.equal(h.controller.getState().screen, 'signing-out')
      for (const section of Object.values(h.controller.getState().sections)) assert.equal(section.data, null)
      successfulLogout.resolve({ data: null, error: null })
      await retry
      await drainMicrotasks()
      assert.equal(h.controller.getState().screen, 'signed-out')
      for (const section of Object.values(h.controller.getState().sections)) assert.equal(section.data, null)
    })
  }
})

test('a signed-in callback queued before logout cannot restore the completed session', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session()
  // The SDK callback fires now; controller delivery remains queued on its zero-delay timer.
  h.emitSession('operator-a')
  await h.controller.signOut()
  assert.equal(h.controller.getState().screen, 'signed-out')
  const snapshotStart = h.snapshots.length
  const requests = h.requests.length
  await h.clock.advance(0)
  assert.equal(h.controller.getState().screen, 'signed-out')
  assert.equal(h.requests.length, requests, 'An obsolete auth event must not restart data loading')
  for (const snapshot of h.snapshots.slice(snapshotStart)) {
    assert.equal(snapshot.screen, 'signed-out')
    for (const section of Object.values(snapshot.sections)) assert.equal(section.data, null)
  }
})

test('a new auth epoch cannot be overwritten by the previous user request', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  const old = deferred<QueryResult>()
  h.providers.set('site_overview', () => old.promise)
  await h.session('operator-a')
  h.providers.set('site_overview', () => ({ data: [healthySite({ id: 2, name: 'Second operator site' })], error: null }))
  h.providers.set('monitor_operators', () => ({ data: { user_id: 'operator-b' }, error: null }))
  await h.session('operator-b')
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'Second operator site')
  old.resolve({ data: [healthySite({ name: 'First operator secret' })], error: null })
  await drainMicrotasks()
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'Second operator site')
  assert.equal(h.controller.getState().refresh.busy, false)
})

test('data auth failure verifies the user and clears an expired session', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  const verification = deferred<AuthResult>()
  h.authResponses.getUser = () => verification.promise
  h.providers.set('site_overview', () => ({ data: null, error: { message: 'JWT expired', status: 401, code: 'PGRST301' } }))
  await h.session()
  assert.equal(h.getUserCalls, 1)
  verification.resolve({ data: { user: null }, error: { message: 'Session expired', status: 401 } })
  await drainMicrotasks()
  const state = h.controller.getState()
  assert.equal(state.screen, 'signed-out')
  assert.match(state.login.error ?? '', /session.*(?:end|expir)|sign in again/i)
  for (const section of Object.values(state.sections)) assert.equal(section.data, null)
  assert.ok(h.signOuts.length > 0)
})

test('a network error during auth verification does not incorrectly sign the user out', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  h.authResponses.getUser = () => Promise.reject(new Error('Network disconnected'))
  h.providers.set('site_overview', () => ({ data: null, error: { message: 'JWT rejected', status: 401 } }))
  await h.session()
  assert.equal(h.getUserCalls, 1)
  assert.equal(h.controller.getState().screen, 'board')
  assert.equal(h.controller.getState().sections.sites.status, 'error')
  assert.equal(h.signOuts.length, 0)
})

test('query timeout unlocks refresh and allows recovery without accepting its late response', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  const stalled = deferred<QueryResult>()
  h.providers.set('site_overview', () => stalled.promise)
  await h.session()
  await h.clock.advance(14_999)
  assert.equal(h.controller.getState().refresh.busy, true)
  await h.clock.advance(1)
  const timedOut = h.controller.getState()
  assert.equal(timedOut.refresh.busy, false)
  assert.equal(timedOut.sections.sites.status, 'error')
  assert.equal(timedOut.sections.sites.error?.kind, 'timeout')
  assert.equal(timedOut.sections.sites.data, null)
  assert.equal(timedOut.sections.accounts.status, 'ready')
  h.providers.set('site_overview', () => ({ data: [healthySite({ name: 'After timeout' })], error: null }))
  assert.equal(await h.controller.refresh({ manual: true }), true)
  stalled.resolve({ data: [healthySite({ name: 'Expired result' })], error: null })
  await drainMicrotasks()
  assert.equal(h.controller.getState().sections.sites.data?.[0].name, 'After timeout')
  assert.equal(h.controller.getState().sections.sites.error, null)
})

test('failed polling keeps the fixed 30-second cadence rather than backing off to 60 seconds', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  h.providers.set('site_overview', () => ({ data: null, error: { message: 'Unavailable', status: 503 } }))
  await h.session()
  assert.equal(h.calls('site_overview'), 1)
  for (let round = 0; round < 4; round += 1) {
    await h.clock.advance(29_999)
    assert.equal(h.calls('site_overview'), round + 1)
    await h.clock.advance(1)
    assert.equal(h.calls('site_overview'), round + 2)
    assert.equal(h.controller.getState().refresh.busy, false)
  }
})

test('local age ticks announce stale, recovery, and outage transitions only once', async (t) => {
  const h = harness({ refreshMs: 1_000_000 })
  t.after(() => h.controller.dispose())
  h.providers.set('site_overview', () => ({ data: [healthySite({ last_checked_at: new Date(NOW - 145_000).toISOString() })], error: null }))
  await h.session()
  const baselineNotices = h.announcements.length
  const requests = h.requests.length
  await h.clock.advance(5_000)
  assert.equal(h.announcements.length, baselineNotices, 'The exact freshness boundary is still fresh')
  await h.clock.advance(5_000)
  assert.equal(h.announcements.length, baselineNotices + 1)
  assert.match(h.announcements.at(-1) ?? '', /Public website.*(?:not.*check|stale|overdue)/i)
  await h.clock.advance(10_000)
  assert.equal(h.announcements.length, baselineNotices + 1)
  assert.equal(h.requests.length, requests, 'Age ticks must not fetch')

  h.providers.set('site_overview', () => ({ data: [healthySite({ last_checked_at: new Date(h.clock.time).toISOString() })], error: null }))
  await h.controller.refresh()
  assert.equal(h.announcements.length, baselineNotices + 2)
  assert.match(h.announcements.at(-1) ?? '', /Public website.*(?:again|recover|fresh)/i)
  await h.controller.refresh()
  assert.equal(h.announcements.length, baselineNotices + 2, 'An unchanged poll is silent')
  h.providers.set('site_overview', () => ({ data: [healthySite({ status: 'down', consecutive_failures: 3, last_checked_at: new Date(h.clock.time).toISOString() })], error: null }))
  await h.controller.refresh()
  assert.equal(h.announcements.length, baselineNotices + 3)
  assert.match(h.announcements.at(-1) ?? '', /Public website.*down/i)
  await h.controller.refresh()
  assert.equal(h.announcements.length, baselineNotices + 3)
  h.providers.set('site_overview', () => ({ data: [healthySite({ last_checked_at: new Date(h.clock.time).toISOString() })], error: null }))
  await h.controller.refresh()
  assert.equal(h.announcements.length, baselineNotices + 4)
  assert.match(h.announcements.at(-1) ?? '', /Public website.*(?:back up|recover)/i)
})

test('hidden polling defers requests and visibility refreshes once without overlap', async (t) => {
  const h = harness()
  t.after(() => h.controller.dispose())
  await h.session()
  h.setVisible(false)
  await h.clock.advance(60_000)
  assert.equal(h.calls('site_overview'), 1)
  const visible = deferred<QueryResult>()
  h.providers.set('site_overview', () => visible.promise)
  h.setVisible(true)
  h.controller.handleVisibility()
  h.controller.handleVisibility()
  await drainMicrotasks()
  assert.equal(h.calls('site_overview'), 2)
  const refresh = h.controller.refresh()
  visible.resolve({ data: [healthySite({ last_checked_at: new Date(h.clock.time).toISOString() })], error: null })
  await refresh
  assert.equal(h.controller.getState().refresh.busy, false)
})
