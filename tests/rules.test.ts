import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type Deployment,
  deploymentAlerts,
  formatDuration,
  nextSiteState,
  nextTokenState,
  TOKEN_EXPIRY_REPEAT_MS,
} from '../supabase/functions/_shared/rules.ts'
import { parseDeployment } from '../supabase/functions/_shared/vercel.ts'

const NOW = new Date('2026-12-20T12:00:00Z')
const DAY = 86_400_000

test('site goes down only after the failure threshold, once', () => {
  let state = { status: 'up' as const, consecutiveFailures: 0 }
  const transitions = []
  for (let i = 0; i < 5; i++) {
    const next = nextSiteState(state, false, 3)
    transitions.push(next.transition)
    state = next as typeof state
  }
  assert.deepEqual(transitions, [null, null, 'down', null, null])
  assert.equal(state.consecutiveFailures, 5)
})

test('a success below the threshold resets the count without alerting', () => {
  const failing = nextSiteState({ status: 'up', consecutiveFailures: 1 }, false, 3)
  const ok = nextSiteState(failing, true, 3)
  assert.deepEqual(ok, { status: 'up', consecutiveFailures: 0, transition: null })
})

test('a new site that is already down alerts; recovery alerts once', () => {
  const down = nextSiteState({ status: 'unknown', consecutiveFailures: 0 }, false, 1)
  assert.equal(down.transition, 'down')
  const recovered = nextSiteState(down, true, 1)
  assert.equal(recovered.transition, 'recovered')
  assert.equal(nextSiteState(recovered, true, 1).transition, null)
})

test('formatDuration', () => {
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(3 * 60_000 + 5_000), '3m 5s')
  assert.equal(formatDuration(2 * 3_600_000 + 7 * 60_000), '2h 7m')
  assert.equal(formatDuration(3 * DAY + 4 * 3_600_000), '3d 4h')
})

const dep = (over: Partial<Deployment>): Deployment => ({
  id: 'dpl_1',
  projectName: 'client-site',
  projectId: 'prj_1',
  target: 'production',
  state: 'ERROR',
  url: 'client-site-abc.vercel.app',
  inspectorUrl: 'https://vercel.com/acme/client-site/abc',
  branch: 'main',
  commitMessage: 'Fix header\n\nlong body',
  errorCode: 'BUILD_FAILED',
  errorMessage: 'Command "npm run build" exited with 1',
  createdAt: NOW.getTime() - 60_000,
  ...over,
})

test('deploy alerts: production failures new since last poll only', () => {
  const deployments = [
    dep({ id: 'new-fail' }),
    dep({ id: 'known-fail' }),
    dep({ id: 'was-building' }),
    dep({ id: 'preview-fail', target: null }),
    dep({ id: 'ready', state: 'READY' }),
    dep({ id: 'ancient-fail', createdAt: NOW.getTime() - 3 * DAY }),
  ]
  const previous = new Map([['known-fail', 'ERROR'], ['was-building', 'BUILDING']])
  const alerts = deploymentAlerts('acct', deployments, previous, false, NOW)
  assert.deepEqual(alerts.map((a) => a.deploymentId), ['new-fail', 'was-building'])
  assert.match(alerts[0].message, /client-site \(acct\)/)
  assert.match(alerts[0].message, /Commit: Fix header\n/)
  assert.match(alerts[0].message, /BUILD_FAILED – Command "npm run build" exited with 1/)
})

test('deploy alerts: first poll of an account records history silently', () => {
  assert.deepEqual(deploymentAlerts('acct', [dep({})], new Map(), true, NOW), [])
})

test('token: rejection alerts once', () => {
  const prev = { status: 'valid' as const, expiresAt: null, expiryAlertedAt: null }
  const first = nextTokenState('acct', prev, { valid: false }, NOW)
  assert.equal(first.status, 'invalid')
  assert.equal(first.alerts.length, 1)
  assert.match(first.alerts[0].message, /rotate_vercel_token\('acct'/)
  assert.equal(nextTokenState('acct', first, { valid: false }, NOW).alerts.length, 0)
})

test('token: expiry warning inside 7 days, repeated at most daily', () => {
  const expiresAt = new Date(NOW.getTime() + 3 * DAY)
  const fresh = { status: 'valid' as const, expiresAt: null, expiryAlertedAt: null }
  const warned = nextTokenState('acct', fresh, { valid: true, expiresAt }, NOW)
  assert.equal(warned.alerts.length, 1)
  assert.match(warned.alerts[0].message, /expires in 3 day/)
  assert.deepEqual(warned.expiryAlertedAt, NOW)

  const soon = new Date(NOW.getTime() + TOKEN_EXPIRY_REPEAT_MS - 1)
  assert.equal(nextTokenState('acct', warned, { valid: true, expiresAt }, soon).alerts.length, 0)
  const nextDay = new Date(NOW.getTime() + TOKEN_EXPIRY_REPEAT_MS)
  assert.equal(nextTokenState('acct', warned, { valid: true, expiresAt }, nextDay).alerts.length, 1)

  const farOff = new Date(NOW.getTime() + 30 * DAY)
  assert.equal(nextTokenState('acct', fresh, { valid: true, expiresAt: farOff }, NOW).alerts.length, 0)
  assert.equal(nextTokenState('acct', fresh, { valid: true, expiresAt: null }, NOW).alerts.length, 0)
})

test('parseDeployment reads the v7 list shape', () => {
  const parsed = parseDeployment({
    uid: 'dpl_x',
    name: 'shop',
    projectId: 'prj_9',
    target: 'production',
    readyState: 'ERROR',
    url: 'shop-x.vercel.app',
    inspectorUrl: 'https://vercel.com/me/shop/x',
    createdAt: 1_700_000_000_000,
    errorCode: 'BUILD_FAILED',
    meta: { githubCommitRef: 'main', githubCommitMessage: 'bump deps' },
  })
  assert.deepEqual(parsed, {
    id: 'dpl_x',
    projectName: 'shop',
    projectId: 'prj_9',
    target: 'production',
    state: 'ERROR',
    url: 'shop-x.vercel.app',
    inspectorUrl: 'https://vercel.com/me/shop/x',
    branch: 'main',
    commitMessage: 'bump deps',
    errorCode: 'BUILD_FAILED',
    errorMessage: null,
    createdAt: 1_700_000_000_000,
  })
})
