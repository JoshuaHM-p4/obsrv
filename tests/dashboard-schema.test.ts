// Dashboard view contract against the real migrations in PGlite: appended fields, sample windows, and access.

import { PGlite } from '@electric-sql/pglite'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { before, test } from 'node:test'

const root = new URL('../', import.meta.url)
const migrationsDir = new URL('supabase/migrations/', root)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const operator = '00000000-0000-0000-0000-0000000000a1'
const outsider = '00000000-0000-0000-0000-0000000000a2'

const db = new PGlite()
const query = async (text: string, params: unknown[] = []) =>
  (await db.query<Record<string, unknown>>(text, params)).rows

/** Runs one statement as a Data API role with the given JWT subject. */
async function as(role: 'anon' | 'authenticated', sub: string | null, sql: string) {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub', '${sub ?? ''}', false);`)
  try {
    return await query(sql)
  } finally {
    await db.exec('reset role')
  }
}

// Fixed reference instant; window edges are hours away from every sample, so view evaluation time never matters.
const now = Date.now()
const ago = (ms: number) => new Date(now - ms)

before(async () => {
  await db.exec(readFileSync(new URL('tests/supabase-stubs.sql', root), 'utf8'))
  for (const file of readdirSync(migrationsDir).sort()) {
    // Extensions are stubbed in supabase-stubs.sql; PGlite cannot install pg_cron/pg_net.
    const sql = readFileSync(new URL(file, migrationsDir), 'utf8').replace(/^create extension .*$/gm, '')
    await db.exec(sql)
  }

  await db.exec(`
    insert into auth.users (id, email) values ('${operator}', 'ops@example.com'), ('${outsider}', 'outsider@example.com');
    insert into public.monitor_operators (user_id) values ('${operator}');
    insert into public.vercel_accounts (label, token_secret_id, poll_interval_seconds)
      values ('slow-poll', gen_random_uuid(), 900);
    insert into public.sites (name, url, account_id, interval_seconds, failure_threshold)
      select 'Tuned', 'https://tuned.example/', id, 300, 5 from public.vercel_accounts where label = 'slow-poll';
    insert into public.sites (name, url) values ('Defaults', 'https://defaults.example/');
  `)

  // Tuned site samples, newest last: one outside 7d, two inside 7d only, three inside 24h.
  const samples: [number, boolean][] = [
    [8 * DAY, true],
    [6 * DAY, false],
    [2 * DAY, true],
    [23 * HOUR, true],
    [1 * HOUR, false],
    [10 * MINUTE, true],
  ]
  for (const [age, ok] of samples) {
    await query(
      `insert into public.checks (site_id, checked_at, ok) select id, $1, $2 from public.sites where name = 'Tuned'`,
      [ago(age).toISOString(), ok],
    )
  }
})

const siteFields = `
  name, interval_seconds, failure_threshold, account_id, account_label,
  checks_24h::int as checks_24h, checks_7d::int as checks_7d,
  first_check_24h, first_check_7d, uptime_24h::text as uptime_24h, uptime_7d::text as uptime_7d
`

test('views append the new fields after the existing columns', async () => {
  const columns = async (view: string) =>
    (await query(
      `select column_name, data_type from information_schema.columns
       where table_schema = 'public' and table_name = $1 order by ordinal_position`,
      [view],
    )).map((c) => `${c.column_name}:${c.data_type}`)

  assert.deepEqual(await columns('site_overview'), [
    'id:integer', 'name:text', 'url:text', 'enabled:boolean', 'status:text', 'status_changed_at:timestamp with time zone',
    'consecutive_failures:integer', 'failing_since:timestamp with time zone', 'last_checked_at:timestamp with time zone',
    'last_status_code:integer', 'last_latency_ms:integer', 'last_error:text', 'account_label:text', 'vercel_project:text',
    'uptime_24h:numeric', 'uptime_7d:numeric', 'recent_checks:jsonb', 'last_deploy_state:text',
    'last_deploy_at:timestamp with time zone', 'last_deploy_inspector_url:text',
    'interval_seconds:integer', 'failure_threshold:integer', 'account_id:integer', 'checks_24h:bigint', 'checks_7d:bigint',
    'first_check_24h:timestamp with time zone', 'first_check_7d:timestamp with time zone', 'favicon_url:text',
  ])
  assert.deepEqual(await columns('account_overview'), [
    'id:integer', 'label:text', 'enabled:boolean', 'last_polled_at:timestamp with time zone', 'last_poll_error:text',
    'token_status:text', 'token_expires_at:timestamp with time zone', 'poll_interval_seconds:integer',
  ])
})

test('operator reads configured cadence, threshold, and sample coverage per window', async () => {
  const [{ id: accountId }] = await query(`select id from public.vercel_accounts where label = 'slow-poll'`)
  assert.deepEqual(await as('authenticated', operator, 'select id, label, poll_interval_seconds from public.account_overview'), [
    { id: accountId, label: 'slow-poll', poll_interval_seconds: 900 },
  ])

  const sites = await as('authenticated', operator, `select ${siteFields} from public.site_overview order by name`)
  assert.deepEqual(sites, [
    {
      name: 'Defaults',
      interval_seconds: 60,
      failure_threshold: 3,
      account_id: null,
      account_label: null,
      checks_24h: 0,
      checks_7d: 0,
      first_check_24h: null,
      first_check_7d: null,
      uptime_24h: null,
      uptime_7d: null,
    },
    {
      name: 'Tuned',
      interval_seconds: 300,
      failure_threshold: 5,
      account_id: accountId,
      account_label: 'slow-poll',
      checks_24h: 3,
      checks_7d: 5,
      first_check_24h: ago(23 * HOUR),
      first_check_7d: ago(6 * DAY),
      uptime_24h: '66.67',
      uptime_7d: '60.00',
    },
  ])
})

test('favicons are optional, HTTP(S)-only and readable through the operator view', async () => {
  assert.deepEqual(await as('authenticated', operator, `select favicon_url from public.site_overview where name='Defaults'`), [{ favicon_url: null }])
  await query(`update public.sites set favicon_url=$1 where name='Defaults'`, ['https://defaults.example/brand.svg'])
  assert.deepEqual(await as('authenticated', operator, `select favicon_url from public.site_overview where name='Defaults'`), [{ favicon_url: 'https://defaults.example/brand.svg' }])
  await assert.rejects(query(`update public.sites set favicon_url=$1 where name='Defaults'`, ['javascript:alert(1)']), /check constraint/)
  await assert.rejects(as('authenticated', operator, `update public.sites set favicon_url='https://other.example/icon.svg'`), /permission denied/)
})

test('expanded views stay operator-only and never expose the token secret id', async () => {
  assert.equal((await as('authenticated', outsider, 'select id from public.site_overview')).length, 0)
  assert.equal((await as('authenticated', outsider, 'select poll_interval_seconds from public.account_overview')).length, 0)
  await assert.rejects(as('anon', null, 'select id from public.site_overview'), /permission denied/)
  await assert.rejects(as('anon', null, 'select id from public.account_overview'), /permission denied/)
  await assert.rejects(as('authenticated', operator, 'select token_secret_id from public.vercel_accounts'), /permission denied/)
  await assert.rejects(as('authenticated', operator, 'select * from public.vercel_accounts'), /permission denied/)
  await assert.rejects(as('authenticated', operator, 'update public.vercel_accounts set poll_interval_seconds = 60'), /permission denied/)
})
