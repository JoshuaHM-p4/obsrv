// Pure rendering: rows from the Data API in, HTML strings out.

const TAPE_LENGTH = 40

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function ago(iso, now = Date.now()) {
  if (!iso) return 'never'
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`
  return `${Math.floor(s / 86400)}d ago`
}

function span(fromIso, toIso, now = Date.now()) {
  const s = Math.max(0, Math.round(((toIso ? new Date(toIso).getTime() : now) - new Date(fromIso).getTime()) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
}

const pct = (value) => (value == null ? '–' : `${Number(value).toFixed(Number(value) === 100 ? 0 : 2)}%`)

export function renderVerdict(sites) {
  const active = sites.filter((s) => s.enabled)
  const down = active.filter((s) => s.status === 'down')
  const pending = active.filter((s) => s.status === 'unknown')
  if (active.length === 0) {
    return { tone: 'idle', headline: 'No sites yet', detail: 'Add a production URL to public.sites to start checking it every minute.' }
  }
  if (down.length) {
    return {
      tone: 'down',
      headline: `${down.length} of ${active.length} ${active.length === 1 ? 'site' : 'sites'} down`,
      detail: down.map((s) => `${s.name}: ${s.last_error ?? 'failing'} (since ${ago(s.failing_since)})`).join(' · '),
    }
  }
  const failing = active.filter((s) => s.consecutive_failures > 0)
  return {
    tone: failing.length ? 'warn' : 'up',
    headline: `All ${active.length} ${active.length === 1 ? 'site' : 'sites'} up`,
    detail: failing.length
      ? `${failing.map((s) => s.name).join(', ')} failed the latest check; alerting after repeated failures.`
      : pending.length
      ? `${pending.length} waiting for a first check.`
      : 'Every site passed its latest check.',
  }
}

function tape(ticks) {
  const recent = (ticks ?? []).slice(-TAPE_LENGTH)
  const pad = Array.from({ length: TAPE_LENGTH - recent.length }, () => '<i class="tick tick-empty"></i>')
  const marks = recent.map((t) => {
    // Height encodes latency (2 s fills the strip); failures always fill it.
    const h = t.ok ? Math.round(18 + 82 * Math.min(1, (t.ms ?? 0) / 2000)) : 100
    const label = `${new Date(t.at).toLocaleTimeString()} · ${t.ok ? `${t.ms} ms` : 'failed'}`
    return `<i class="tick ${t.ok ? 'tick-ok' : 'tick-fail'}" style="--h:${h}%" title="${escapeHtml(label)}"></i>`
  })
  return `<div class="tape" role="img" aria-label="Last ${recent.length} checks, oldest first">${pad.join('')}${marks.join('')}</div>`
}

const DEPLOY_TONE = { READY: 'up', ERROR: 'down', BUILDING: 'warn', QUEUED: 'warn', INITIALIZING: 'warn', CANCELED: 'idle' }

export function renderSites(sites) {
  if (sites.length === 0) return '<p class="empty">No sites. Insert rows into <code>public.sites</code> from the SQL editor.</p>'
  return sites.map((s) => {
    const status = s.enabled ? s.status : 'paused'
    const since = s.status_changed_at ? `${s.status === 'down' ? 'down' : 'up'} ${span(s.status_changed_at, null)}` : 'no change yet'
    const deploy = s.last_deploy_state
      ? `<a class="chip chip-${DEPLOY_TONE[s.last_deploy_state] ?? 'idle'}" href="${escapeHtml(s.last_deploy_inspector_url)}" target="_blank" rel="noreferrer">${escapeHtml(s.last_deploy_state.toLowerCase())} · ${ago(s.last_deploy_at)}</a>`
      : '<span class="muted">no deploy data</span>'
    return `
      <article class="site site-${status}">
        <header class="site-id">
          <span class="dot" aria-hidden="true"></span>
          <div>
            <h3>${escapeHtml(s.name)}</h3>
            <a class="url" href="${escapeHtml(s.url)}" target="_blank" rel="noreferrer">${escapeHtml(s.url.replace(/^https?:\/\//, ''))}</a>
          </div>
          <span class="status-word">${status}</span>
        </header>
        ${tape(s.recent_checks)}
        <dl class="site-stats">
          <div><dt>24 h</dt><dd>${pct(s.uptime_24h)}</dd></div>
          <div><dt>7 d</dt><dd>${pct(s.uptime_7d)}</dd></div>
          <div><dt>Latency</dt><dd>${s.last_latency_ms == null ? '–' : `${s.last_latency_ms} ms`}</dd></div>
          <div><dt>Checked</dt><dd>${ago(s.last_checked_at)}</dd></div>
        </dl>
        <footer class="site-meta">
          <span>${escapeHtml(since)}</span>
          ${s.account_label ? `<span>${escapeHtml(s.account_label)}${s.vercel_project ? ` / ${escapeHtml(s.vercel_project)}` : ''}</span>` : ''}
          ${deploy}
          ${s.status !== 'up' && s.last_error ? `<span class="error">${escapeHtml(s.last_error)}</span>` : ''}
        </footer>
      </article>`
  }).join('')
}

export function renderIncidents(incidents, siteNames) {
  if (incidents.length === 0) return '<p class="empty">No incidents recorded.</p>'
  return `<ol class="log">${incidents.map((i) => `
    <li class="${i.resolved_at ? '' : 'log-open'}">
      <time datetime="${escapeHtml(i.started_at)}">${new Date(i.started_at).toLocaleString()}</time>
      <strong>${escapeHtml(siteNames.get(i.site_id) ?? `Site ${i.site_id}`)}</strong>
      <span>${i.resolved_at ? `down ${span(i.started_at, i.resolved_at)}` : `ongoing, ${span(i.started_at, null)}`}</span>
      <span class="muted">${escapeHtml(i.cause ?? '')}</span>
    </li>`).join('')}</ol>`
}

export function renderDeploys(deploys, accountLabels) {
  if (deploys.length === 0) return '<p class="empty">No production deploys seen yet. Add a Vercel account to track builds.</p>'
  return `<ol class="log">${deploys.map((d) => `
    <li>
      <time datetime="${escapeHtml(d.created_at)}">${ago(d.created_at)}</time>
      <strong>${escapeHtml(d.project_name)}</strong>
      <a class="chip chip-${DEPLOY_TONE[d.state] ?? 'idle'}" href="${escapeHtml(d.inspector_url)}" target="_blank" rel="noreferrer">${escapeHtml(d.state.toLowerCase())}</a>
      <span class="muted">${escapeHtml(accountLabels.get(d.account_id) ?? '')}${d.branch ? ` · ${escapeHtml(d.branch)}` : ''}${d.commit_message ? ` · ${escapeHtml(d.commit_message.split('\n')[0])}` : ''}</span>
    </li>`).join('')}</ol>`
}

export function renderAccounts(accounts, now = Date.now()) {
  if (accounts.length === 0) {
    return '<p class="empty">No Vercel accounts. Run <code>select monitor_private.add_vercel_account(\'label\', \'token\');</code> in the SQL editor.</p>'
  }
  return `<ol class="log">${accounts.map((a) => {
    const expiresInDays = a.token_expires_at ? (new Date(a.token_expires_at).getTime() - now) / 86_400_000 : null
    const tone = !a.enabled ? 'idle' : a.token_status === 'invalid' ? 'down' : expiresInDays != null && expiresInDays < 7 ? 'warn' : a.token_status === 'valid' ? 'up' : 'idle'
    const expiry = a.token_expires_at ? `token expires ${new Date(a.token_expires_at).toLocaleDateString()}` : 'token has no expiry'
    return `
    <li>
      <strong>${escapeHtml(a.label)}</strong>
      <span class="chip chip-${tone}">${a.enabled ? escapeHtml(a.token_status) : 'disabled'}</span>
      <span class="muted">synced ${ago(a.last_polled_at, now)} · ${escapeHtml(expiry)}</span>
      ${a.last_poll_error ? `<span class="error">${escapeHtml(a.last_poll_error)}</span>` : ''}
    </li>`
  }).join('')}</ol>`
}

export function renderUndelivered(alerts) {
  const failed = alerts.filter((a) => a.attempts > 0)
  if (failed.length === 0) return ''
  return `<strong>${failed.length} ${failed.length === 1 ? 'alert has' : 'alerts have'} not reached your phone.</strong>
    Latest error: ${escapeHtml(failed[failed.length - 1].last_error ?? 'unknown')}. Check the Telegram/Discord secrets of the monitor-tick function.`
}
