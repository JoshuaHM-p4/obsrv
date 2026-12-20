import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.1'
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config.js'
import {
  renderAccounts,
  renderDeploys,
  renderIncidents,
  renderSites,
  renderUndelivered,
  renderVerdict,
} from './render.js'

const REFRESH_MS = 30_000
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
const $ = (id) => document.getElementById(id)
let timer = null

async function load() {
  const [sites, incidents, deploys, accounts, alerts] = await Promise.all([
    supabase.from('site_overview').select('*').order('name'),
    supabase.from('incidents').select('id, site_id, started_at, resolved_at, cause').order('started_at', { ascending: false }).limit(15),
    supabase.from('deployments')
      .select('id, account_id, project_name, state, branch, commit_message, created_at, inspector_url')
      .eq('target', 'production').order('created_at', { ascending: false }).limit(15),
    supabase.from('account_overview').select('*').order('label'),
    supabase.from('alerts').select('id, attempts, last_error').is('sent_at', null).order('id'),
  ])
  const failed = [sites, incidents, deploys, accounts, alerts].find((r) => r.error)
  if (failed) throw failed.error

  const verdict = renderVerdict(sites.data)
  document.body.dataset.tone = verdict.tone
  document.title = `${verdict.tone === 'down' ? '▼ ' : ''}${verdict.headline} · Uptime`
  $('headline').textContent = verdict.headline
  $('detail').textContent = verdict.detail
  $('sites').innerHTML = renderSites(sites.data)
  $('incidents').innerHTML = renderIncidents(incidents.data, new Map(sites.data.map((s) => [s.id, s.name])))
  $('deploys').innerHTML = renderDeploys(deploys.data, new Map(accounts.data.map((a) => [a.id, a.label])))
  $('accounts').innerHTML = renderAccounts(accounts.data)
  const undelivered = renderUndelivered(alerts.data)
  $('undelivered').innerHTML = undelivered
  $('undelivered').hidden = !undelivered
  $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`
  $('load-error').hidden = true
}

async function refresh() {
  try {
    await load()
  } catch (err) {
    $('load-error').textContent = `Could not load monitor data: ${err.message ?? err}. Retrying in ${REFRESH_MS / 1000} s.`
    $('load-error').hidden = false
  }
}

function showBoard(signedIn) {
  $('login').hidden = signedIn
  $('board').hidden = !signedIn
  clearInterval(timer)
  if (signedIn) {
    refresh()
    timer = setInterval(refresh, REFRESH_MS)
  }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = new FormData(event.currentTarget)
  $('login-error').hidden = true
  const { error } = await supabase.auth.signInWithPassword({ email: form.get('email'), password: form.get('password') })
  if (error) {
    $('login-error').textContent = `Sign-in failed: ${error.message}`
    $('login-error').hidden = false
  }
})

$('sign-out').addEventListener('click', () => supabase.auth.signOut())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('board').hidden) refresh()
})
// Deferred: calling Supabase from inside the auth callback can deadlock the client.
supabase.auth.onAuthStateChange((_event, session) => setTimeout(() => showBoard(Boolean(session)), 0))
