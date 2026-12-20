// Runs the real migrations and the real tick against Postgres (PGlite) with a scripted network.

import { PGlite } from '@electric-sql/pglite'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { before, test } from 'node:test'
import type { Notifier } from '../supabase/functions/_shared/notify.ts'
import { type Query, runTick, type TickSummary } from '../supabase/functions/_shared/tick.ts'

const root = new URL('../', import.meta.url)
const migrationsDir = new URL('supabase/migrations/', root)
const DAY = 86_400_000

const db = new PGlite()
const query: Query = async (text, params) => (await db.query(text, params)).rows as Record<string, unknown>[]

before(async () => {
  await db.exec(readFileSync(new URL('tests/supabase-stubs.sql', root), 'utf8'))
  for (const file of readdirSync(migrationsDir).sort()) {
    // Extensions are stubbed in supabase-stubs.sql; PGlite cannot install pg_cron/pg_net.
    const sql = readFileSync(new URL(file, migrationsDir), 'utf8').replace(/^create extension .*$/gm, '')
    await db.exec(sql)
  }
})

// ---------------------------------------------------------------------------
// Scripted network
// ---------------------------------------------------------------------------

const net = {
  siteStatus: new Map<string, number>([
    ['https://ok.example/', 200],
    ['https://flaky.example/', 503],
    ['https://text.example/', 200],
  ]),
  tokens: new Map<string, { status: number; expiresAt?: number }>([
    ['tok-a', { status: 200, expiresAt: Date.now() + 3 * DAY }],
    ['tok-b', { status: 403 }],
  ]),
  deployments: [] as Record<string, unknown>[],
  telegramUp: true,
  telegram: [] as string[],
  heartbeats: 0,
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input)
  const auth = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? ''
  if (url === 'https://api.vercel.com/v5/user/tokens/current') {
    const token = net.tokens.get(auth)!
    return Response.json({ token: { expiresAt: token.expiresAt } }, { status: token.status })
  }
  if (url.startsWith('https://api.vercel.com/v7/deployments')) {
    return Response.json({ deployments: net.deployments, pagination: {} })
  }
  if (url.startsWith('https://api.telegram.org/')) {
    if (!net.telegramUp) return new Response('Bad Gateway', { status: 502 })
    net.telegram.push(JSON.parse(String(init?.body)).text)
    return Response.json({ ok: true })
  }
  if (url === 'https://hc.example/ping') {
    net.heartbeats++
    return new Response('OK')
  }
  const status = net.siteStatus.get(url)
  if (status === undefined) throw new TypeError(`unexpected fetch ${url}`)
  const headers = status === 503 ? { 'x-vercel-error': 'FUNCTION_INVOCATION_FAILED' } : undefined
  return new Response('<html>Welcome to Acme</html>', { status, headers })
}

const telegram: Notifier = {
  name: 'telegram',
  async send(message) {
    const res = await fakeFetch('https://api.telegram.org/botX/sendMessage', {
      method: 'POST',
      body: JSON.stringify({ text: message }),
    })
    if (!res.ok) throw new Error(`Telegram ${res.status}`)
  },
}

/** Makes every site, account, and alert due again, as if the next minute had arrived. */
async function tick(): Promise<TickSummary> {
  await db.exec(`
    update public.sites set next_check_at = now();
    update public.vercel_accounts set next_poll_at = now();
    update public.alerts set last_attempt_at = null;
  `)
  return runTick({ query, fetch: fakeFetch, notifiers: [telegram], heartbeatUrl: 'https://hc.example/ping' })
}

const takeTelegram = () => net.telegram.splice(0)
const deployment = (uid: string, readyState: string, target: string | null) => ({
  uid,
  name: 'acme-web',
  projectId: 'prj_acme',
  target,
  readyState,
  url: `${uid}.vercel.app`,
  inspectorUrl: `https://vercel.com/me/acme-web/${uid}`,
  createdAt: Date.now() - 60_000,
  meta: { githubCommitRef: 'main', githubCommitMessage: `commit ${uid}` },
})

// ---------------------------------------------------------------------------

test('full monitor lifecycle', async () => {
  await db.exec(`
    select monitor_private.add_vercel_account('acme', 'tok-a');
    select monitor_private.add_vercel_account('side-project', 'tok-b');
    insert into public.sites (name, url, account_id, vercel_project)
      values ('Acme', 'https://flaky.example/', (select id from public.vercel_accounts where label = 'acme'), 'acme-web');
    insert into public.sites (name, url) values ('Healthy', 'https://ok.example/');
    insert into public.sites (name, url, expect_text, failure_threshold)
      values ('Keyword', 'https://text.example/', 'Checkout', 1);
  `)
  net.deployments = [deployment('dpl_old', 'ERROR', 'production')]

  // Tick 1: flaky fails once (below threshold); keyword site is down at threshold 1;
  // first poll of acme records the old failed deploy silently; token warnings fire.
  let summary = await tick()
  assert.deepEqual(summary.errors, [])
  assert.equal(summary.sitesChecked, 3)
  assert.equal(summary.accountsPolled, 2)
  assert.deepEqual(summary.transitions, ['Keyword: down'])
  let messages = takeTelegram()
  assert.equal(messages.length, 3)
  assert.ok(messages.some((m) => m.startsWith('🔴 DOWN: Keyword') && m.includes('does not contain "Checkout"')))
  assert.ok(messages.some((m) => m.startsWith('⏳ Vercel token for "acme" expires in 2 day') || m.startsWith('⏳ Vercel token for "acme" expires in 3 day')))
  assert.ok(messages.some((m) => m.startsWith('⚠️ Vercel token for "side-project" was rejected')))
  assert.ok(!messages.some((m) => m.includes('dpl_old')))
  assert.equal(net.heartbeats, 1)

  const [acme] = await query(`select token_status, last_polled_at, last_poll_error from public.vercel_accounts where label = 'acme'`, [])
  assert.equal(acme.token_status, 'valid')
  assert.ok(acme.last_polled_at instanceof Date)
  assert.equal(acme.last_poll_error, null)
  const [side] = await query(`select token_status, last_polled_at, last_poll_error from public.vercel_accounts where label = 'side-project'`, [])
  assert.deepEqual(side, { token_status: 'invalid', last_polled_at: null, last_poll_error: 'Token rejected by Vercel' })

  // Tick 2: second failure, a production build starts; no repeat token alerts.
  net.deployments = [deployment('dpl_new', 'BUILDING', 'production'), deployment('dpl_old', 'ERROR', 'production')]
  summary = await tick()
  assert.deepEqual(summary.errors, [])
  assert.deepEqual(summary.transitions, [])
  assert.deepEqual(takeTelegram(), [])

  // Tick 3: third failure takes Acme down; the build fails; a failed preview stays quiet.
  net.deployments = [
    deployment('dpl_preview', 'ERROR', null),
    deployment('dpl_new', 'ERROR', 'production'),
    deployment('dpl_old', 'ERROR', 'production'),
  ]
  summary = await tick()
  assert.deepEqual(summary.transitions, ['Acme: down'])
  messages = takeTelegram()
  assert.equal(messages.length, 2)
  assert.ok(messages.some((m) => m.startsWith('🔴 DOWN: Acme\nhttps://flaky.example/\nHTTP 503 FUNCTION_INVOCATION_FAILED\nFailed 3 checks')))
  assert.ok(messages.some((m) => m.startsWith('❌ Production deploy failed: acme-web (acme)') && m.includes('commit dpl_new')))

  const [incident] = await query(`
    select i.resolved_at, i.started_at = s.failing_since as started_at_first_failure, i.cause
    from public.incidents i join public.sites s on s.id = i.site_id where s.name = 'Acme'`, [])
  assert.deepEqual(incident, { resolved_at: null, started_at_first_failure: true, cause: 'HTTP 503 FUNCTION_INVOCATION_FAILED' })

  // Tick 4: Acme recovers while Telegram is down: the alert stays queued, the tick reports it, no heartbeat.
  net.siteStatus.set('https://flaky.example/', 200)
  net.telegramUp = false
  summary = await tick()
  assert.deepEqual(summary.transitions, ['Acme: recovered'])
  assert.equal(summary.alertsSent, 0)
  assert.equal(summary.alertsPending, 1)
  assert.match(summary.errors.join('\n'), /telegram: Telegram 502/)
  assert.equal(net.heartbeats, 3)

  // Tick 5: Telegram is back; the queued recovery goes out exactly once.
  net.telegramUp = true
  summary = await tick()
  assert.deepEqual(summary.errors, [])
  assert.equal(summary.alertsSent, 1)
  assert.equal(summary.alertsPending, 0)
  messages = takeTelegram()
  assert.equal(messages.length, 1)
  assert.match(messages[0], /^✅ RECOVERED: Acme\nhttps:\/\/flaky\.example\/\nDown for \d+s\.$/)
  assert.equal(net.heartbeats, 4)

  const [acmeSite] = await query(`
    select status, consecutive_failures, failing_since, uptime_24h::float as uptime_24h,
      jsonb_array_length(recent_checks) as recent, last_deploy_state, account_label
    from public.site_overview where name = 'Acme'`, [])
  assert.deepEqual(acmeSite, {
    status: 'up',
    consecutive_failures: 0,
    failing_since: null,
    uptime_24h: 40,
    recent: 5,
    last_deploy_state: 'ERROR',
    account_label: 'acme',
  })
  const [{ open }] = await query(`select count(*)::int as open from public.incidents where resolved_at is null and site_id = (select id from public.sites where name = 'Acme')`, [])
  assert.equal(open, 0)
})

test('a site is probed at most once per interval', async () => {
  const again = await runTick({ query, fetch: fakeFetch, notifiers: [telegram] })
  assert.equal(again.sitesChecked, 0, 'nothing is due right after the previous tick')
  assert.equal(again.accountsPolled, 0)
})

test('token rotation re-validates on the next tick', async () => {
  net.tokens.set('tok-b2', { status: 200 })
  await db.exec(`select monitor_private.rotate_vercel_token('side-project', 'tok-b2')`)
  const [pending] = await query(`select token_status, next_poll_at <= now() as due from public.vercel_accounts where label = 'side-project'`, [])
  assert.deepEqual(pending, { token_status: 'unknown', due: true })
  await tick()
  const [after] = await query(`select token_status, last_poll_error from public.vercel_accounts where label = 'side-project'`, [])
  assert.deepEqual(after, { token_status: 'valid', last_poll_error: null })
})

test('RLS: only operators read monitor data; tokens stay hidden', async () => {
  const operator = '00000000-0000-0000-0000-000000000001'
  const stranger = '00000000-0000-0000-0000-000000000002'
  await db.exec(`
    insert into auth.users (id, email) values ('${operator}', 'ops@example.com'), ('${stranger}', 'other@example.com');
    select monitor_private.add_operator('OPS@example.com');
  `)
  const as = async (role: string, sub: string | null, sql: string) => {
    await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${sub ?? ''}', false);`)
    try {
      return await query(sql, [])
    } finally {
      await db.exec('reset role')
    }
  }

  assert.equal((await as('authenticated', operator, 'select id from public.site_overview')).length, 3)
  assert.equal((await as('authenticated', operator, 'select label from public.account_overview')).length, 2)
  assert.equal((await as('authenticated', stranger, 'select id from public.site_overview')).length, 0)
  assert.equal((await as('authenticated', stranger, 'select id from public.alerts')).length, 0)
  await assert.rejects(as('authenticated', operator, 'select token_secret_id from public.vercel_accounts'), /permission denied/)
  await assert.rejects(as('authenticated', operator, `update public.sites set enabled = false`), /permission denied/)
  await assert.rejects(as('authenticated', operator, 'select * from vault.decrypted_secrets'), /permission denied/)
  await assert.rejects(as('anon', null, 'select id from public.sites'), /permission denied/)
  await assert.rejects(as('authenticated', operator, `select monitor_private.add_operator('x@example.com')`), /permission denied/)
})

test('cron migration schedules the tick with the Vault-held key', async () => {
  await db.exec(`
    select vault.create_secret('https://ref.supabase.co', 'project_url');
    select vault.create_secret('sb_secret_test', 'monitor_secret_key');
  `)
  const jobs = await query('select jobname, schedule, command from cron.jobs order by jobname', [])
  assert.deepEqual(jobs.map((j) => [j.jobname, j.schedule]), [['monitor-retention', '17 3 * * *'], ['monitor-tick', '* * * * *']])
  for (const job of jobs) await db.exec(String(job.command))
  const [request] = await query('select url, headers, timeout_milliseconds from net.requests', [])
  assert.deepEqual(request, {
    url: 'https://ref.supabase.co/functions/v1/monitor-tick',
    headers: { 'Content-Type': 'application/json', apikey: 'sb_secret_test' },
    timeout_milliseconds: 60000,
  })
})
