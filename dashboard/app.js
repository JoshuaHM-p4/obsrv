import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.1'
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config.js'
import { createController, selectSites } from './controller.js'
import { siteDomId } from './model.js'
import {
  ago,
  escapeHtml,
  renderAccounts,
  renderDeploys,
  renderIncidents,
  renderMonitoringHealth,
  renderSites,
  renderUndelivered,
  renderVerdict,
} from './render.js'

const $ = (id) => document.getElementById(id)

// Keep a missing icon hidden across clock updates and data refreshes, until its URL changes.
const failedFaviconURLs = new Set()
document.addEventListener('error', (event) => {
  const image = event.target
  if (!(image instanceof HTMLImageElement) || !image.hasAttribute('data-site-favicon')) return
  failedFaviconURLs.add(image.getAttribute('src'))
  image.hidden = true
}, true)
document.addEventListener('load', (event) => {
  const image = event.target
  if (!(image instanceof HTMLImageElement) || !image.hasAttribute('data-site-favicon')) return
  failedFaviconURLs.delete(image.getAttribute('src'))
  image.hidden = false
}, true)

// ---------------------------------------------------------------------------
// DOM helpers: update in place so open <details>, focus and scroll survive every refresh.
// ---------------------------------------------------------------------------

const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text }
const setHidden = (el, hidden) => { if (el && el.hidden !== hidden) el.hidden = hidden }
const setAttr = (el, name, value) => { if (el && el.getAttribute(name) !== value) el.setAttribute(name, value) }

/** Identity of a node among its siblings: site rows, focusable controls, then ids. */
function keyOf(node) {
  if (node.nodeType !== 1) return null
  return node.getAttribute('data-site-id') != null ? `s:${node.getAttribute('data-site-id')}`
    : node.getAttribute('data-details-key') != null ? `d:${node.getAttribute('data-details-key')}`
    : node.getAttribute('data-focus-key') != null ? `f:${node.getAttribute('data-focus-key')}`
    : node.id ? `i:${node.id}`
    : null
}

// Open <details> by stable key. Rows removed by a filter or a failed refresh come back as they were left.
const openKeys = new Set()
const detailsKey = (details) => details.getAttribute('data-details-key') || details.id
document.addEventListener('toggle', (event) => {
  const details = event.target
  if (!(details instanceof Element) || details.localName !== 'details') return
  const key = detailsKey(details)
  if (!key) return
  if (details.open) openKeys.add(key)
  else openKeys.delete(key)
}, true)

function restoreOpen(node) {
  if (node.nodeType !== 1) return
  const all = node.localName === 'details' ? [node] : []
  all.push(...node.querySelectorAll('details'))
  for (const details of all) {
    const key = detailsKey(details)
    if (key && openKeys.has(key)) details.open = true
  }
}

function syncAttributes(old, next) {
  // `open` belongs to the user once the node exists: refreshes must not collapse or force-open details.
  const userOwnsOpen = old.localName === 'details'
  for (const attr of Array.from(old.attributes)) {
    if (!next.hasAttribute(attr.name) && !(userOwnsOpen && attr.name === 'open')) old.removeAttribute(attr.name)
  }
  for (const attr of Array.from(next.attributes)) {
    if (userOwnsOpen && attr.name === 'open') continue
    if (old.getAttribute(attr.name) !== attr.value) old.setAttribute(attr.name, attr.value)
  }
  if (old.localName === 'img' && next.hasAttribute('data-site-favicon')) {
    old.hidden = failedFaviconURLs.has(next.getAttribute('src'))
  }
}

function patchNode(old, next) {
  if (old.nodeType !== 1) {
    if (old.nodeValue !== next.nodeValue) old.nodeValue = next.nodeValue
    return
  }
  syncAttributes(old, next)
  patchChildren(old, next)
}

const sameKind = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || a.nodeName === b.nodeName)

/** Reconcile `target`'s children with `source`'s, reusing keyed nodes so focus and state persist. */
function patchChildren(target, source) {
  const keyed = new Map()
  const unkeyed = []
  for (const child of target.childNodes) {
    const key = keyOf(child)
    if (key == null) unkeyed.push(child)
    else if (!keyed.has(key)) keyed.set(key, child)
  }
  let unkeyedIndex = 0
  let ref = target.firstChild
  for (const next of Array.from(source.childNodes)) {
    const key = keyOf(next)
    let node = null
    if (key != null) {
      const found = keyed.get(key)
      if (found && sameKind(found, next)) { node = found; keyed.delete(key) }
    } else {
      const candidate = unkeyed[unkeyedIndex]
      if (candidate && sameKind(candidate, next)) { node = candidate; unkeyedIndex += 1 }
    }
    if (node) patchNode(node, next)
    else {
      node = document.importNode(next, true)
      restoreOpen(node)
    }
    if (node === ref) ref = ref.nextSibling
    else target.insertBefore(node, ref)
  }
  while (ref) {
    const after = ref.nextSibling
    target.removeChild(ref)
    ref = after
  }
}

/** Replace a container's content with `html`, in place. A no-op when nothing changed. */
function patchHtml(container, html) {
  if (!container || container.__html === html) return
  container.__html = html
  const active = document.activeElement
  const hadFocus = Boolean(active && active !== container && container.contains(active))
  const focusKey = hadFocus ? active.closest('[data-focus-key]')?.getAttribute('data-focus-key') : null
  const template = document.createElement('template')
  template.innerHTML = html
  patchChildren(container, template.content)
  if (hadFocus && document.activeElement !== active) {
    // Reordering or replacing the focused node drops focus; put it back on the same logical control.
    const target = active.isConnected
      ? active
      : focusKey != null ? container.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`) : null
    if (target) target.focus({ preventScroll: true })
    else {
      container.setAttribute('tabindex', '-1')
      container.focus({ preventScroll: true })
    }
  }
}

/** A message element with optional Retry button; rebuilt only when the message changes. */
function setNotice(el, message, { retry = false } = {}) {
  if (!el) return
  if (!message) {
    // Do not strand keyboard focus on a Retry button that is about to disappear.
    if (el.contains(document.activeElement)) ($('refresh-now') ?? document.body).focus({ preventScroll: true })
    if (!el.hidden) el.hidden = true
    if (el.__message) { el.textContent = ''; el.__message = null; el.__built = null }
    return
  }
  if (!el.__built) {
    const text = document.createElement('span')
    el.replaceChildren(text)
    el.__built = { text, button: null }
  }
  if (el.__message !== message) { el.__built.text.textContent = message; el.__message = message }
  if (retry && !el.__built.button) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'link'
    button.dataset.action = 'refresh'
    button.textContent = 'Retry now'
    el.append(' ', button)
    el.__built.button = button
  } else if (!retry && el.__built.button) {
    el.__built.button.previousSibling.remove()
    el.__built.button.remove()
    el.__built.button = null
  }
  setHidden(el, false)
}

/** `<id>-error` element, created before its section container when the page does not provide one. */
function noticeFor(section) {
  const id = `${section}-error`
  let el = $(id)
  if (!el) {
    const container = $(section === 'alerts' ? 'undelivered' : section)
    if (!container) return null
    el = document.createElement('p')
    el.id = id
    el.className = 'banner banner-down'
    el.setAttribute('role', 'alert')
    el.hidden = true
    container.insertAdjacentElement('beforebegin', el)
  }
  return el
}

// ---------------------------------------------------------------------------
// Text derived from controller state
// ---------------------------------------------------------------------------

const SECTION_LABELS = {
  sites: 'monitor status',
  incidents: 'incident history',
  deploys: 'production deploys',
  accounts: 'Vercel account status',
  alerts: 'undelivered alert status',
}

/** Static per failure (no ages), so the alert role does not repeat on every clock tick. */
function failureText(name, section) {
  const { error } = section
  if (!error) return ''
  const label = SECTION_LABELS[name]
  if (error.kind === 'forbidden') return `You do not have permission to view ${label}. This is a permissions problem, not an empty list.`
  const kept = section.data ? ' Showing earlier results.' : ''
  return `Could not refresh ${label}: ${error.message}.${kept}`
}

function boardVerdict(state) {
  const sites = state.sections.sites
  if (state.access === 'denied') {
    return {
      tone: 'idle',
      headline: 'No operator access',
      detail: 'This account is signed in but is not on the monitor operator list, so no monitor data is shown. Ask an administrator to add it.',
    }
  }
  if (state.access === 'unverified' && !(sites.data?.length > 0)) {
    return {
      tone: 'idle',
      headline: 'Operator access not confirmed',
      detail: `Access could not be checked: ${state.accessError?.message ?? 'unknown error'}. Monitor data is not shown until it can be.`,
    }
  }
  if (sites.data) {
    const verdict = renderVerdict(sites.data, state.now)
    if (sites.status === 'error') verdict.detail = `${verdict.detail} The dashboard could not refresh, so this may be out of date.`
    return verdict
  }
  if (sites.status === 'error') {
    return {
      tone: 'idle',
      headline: sites.error.kind === 'forbidden' ? 'Monitor data not permitted' : 'Monitor data unavailable',
      detail: failureText('sites', sites),
    }
  }
  return { tone: 'idle', headline: 'Loading site status…', detail: 'Fetching the latest recorded checks.' }
}

function sitesNotice(state) {
  const sites = state.sections.sites
  if (sites.status === 'error') {
    if (sites.error.kind === 'forbidden') return failureText('sites', sites)
    return `Could not refresh monitors: ${sites.error.message}.${sites.data ? ' Showing earlier results.' : ''} Retrying automatically.`
  }
  if (state.access === 'unverified' && state.accessError) {
    return `Operator access could not be verified: ${state.accessError.message}. Retrying automatically.`
  }
  return ''
}

// Concise: cadence and meaning live in the static help panel.
function refreshStateText(state) {
  if (state.refresh.busy) return 'Refreshing…'
  if (state.refresh.failed) return 'Refresh failed; retrying.'
  return ''
}

const ATTENTION_LINK_LIMIT = 6

/** Links from the header to the monitors that need attention. */
function attentionLinksHtml(attention) {
  if (!attention?.length) return ''
  const items = attention.slice(0, ATTENTION_LINK_LIMIT).map((a) => `
    <li><a href="#${escapeHtml(siteDomId(a.id))}" data-focus-key="attention:${escapeHtml(a.id)}">${escapeHtml(a.name)}</a> <span class="attention-state">${escapeHtml(a.label)}</span></li>`)
  const more = attention.length > ATTENTION_LINK_LIMIT ? `<li>and ${attention.length - ATTENTION_LINK_LIMIT} more. Use Needs attention to list them.</li>` : ''
  return `<span class="attention-title">Needs attention:</span><ul class="attention-list">${items.join('')}${more}</ul>`
}

/** Open every native <details> that encloses (or is) the element a hash link points to. */
function revealTarget(hash) {
  let id = ''
  try { id = decodeURIComponent(String(hash ?? '').replace(/^#/, '')) } catch { return null }
  const target = id ? document.getElementById(id) : null
  if (!target) return null
  for (let node = target; node; node = node.parentElement?.closest('details') ?? null) {
    if (node.localName === 'details') node.open = true
  }
  return target
}

// A hash present at page load points at rows that do not exist until data arrives: reveal it once.
let pendingHash = location.hash

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const loadingHtml = (what) => `<p class="empty">Loading ${what}…</p>`

function buttonLabel(button, text) {
  const target = button.querySelector('[data-label]') ?? button
  if (!button.dataset.idleLabel) button.dataset.idleLabel = target.textContent.trim()
  setText(target, text ?? button.dataset.idleLabel)
}

function renderLogin(state) {
  const form = $('login-form')
  const busy = state.login.busy
  setNotice($('login-error'), state.login.error)
  if (!form) return
  setAttr(form, 'aria-busy', String(busy))
  const submit = form.querySelector('button[type="submit"]')
  if (submit) {
    // aria-disabled (not disabled) keeps keyboard focus on the button while the request runs.
    setAttr(submit, 'aria-disabled', String(busy))
    buttonLabel(submit, busy ? 'Signing in…' : null)
  }
}

function renderBoard(state) {
  const denied = state.access === 'denied'
  const { sections } = state
  const verdict = boardVerdict(state)
  document.body.dataset.tone = verdict.tone
  document.title = `${verdict.tone === 'down' ? '▼ ' : ''}${verdict.headline} · Obsrv`
  setText($('headline'), verdict.headline)
  setText($('detail'), verdict.detail)
  const attentionHtml = denied || !sections.sites.data ? '' : attentionLinksHtml(verdict.attention)
  patchHtml($('attention-links'), attentionHtml)
  setHidden($('attention-links'), !attentionHtml)

  const fetchedAt = sections.sites.fetchedAt
  setText($('updated'), fetchedAt ? `Dashboard fetched ${ago(fetchedAt, state.now)}` : 'No successful dashboard fetch yet')
  setText($('refresh-state'), refreshStateText(state))
  const refreshButton = $('refresh-now')
  if (refreshButton) {
    setAttr(refreshButton, 'aria-disabled', String(state.refresh.busy))
    setAttr(refreshButton, 'aria-busy', String(state.refresh.busy))
    buttonLabel(refreshButton, state.refresh.busy ? 'Refreshing…' : state.refresh.failed ? 'Retry now' : null)
  }
  setNotice($('load-error'), sitesNotice(state), { retry: true })
  setNotice($('auth-error'), state.authError)

  // Sites: sorted attention-first, optionally filtered, patched per site node.
  const list = selectSites(state)
  let html = ''
  if (denied) html = ''
  else if (!sections.sites.data) html = sections.sites.status === 'loading' ? loadingHtml('monitors') : ''
  else if (list.all.length > 0 && list.visible.length === 0) {
    html = '<p class="empty">No monitors need attention right now. Choose All to see every monitor.</p>'
  } else html = renderSites(list.visible, state.now, { accounts: sections.accounts.data ?? undefined })
  const sitesEl = $('sites')
  patchHtml(sitesEl, html)
  setAttr(sitesEl, 'aria-busy', String(sections.sites.status === 'loading' && !sections.sites.data))
  for (const [id, value] of [['filter-all', 'all'], ['filter-attention', 'attention']]) {
    setAttr($(id), 'aria-pressed', String(state.filter === value))
  }
  const total = list.all.length
  setText($('site-count'), !list.available || denied ? ''
    : state.filter === 'attention' ? `(${list.attentionCount} of ${total})`
    : `(${total})`)

  // Integration warning near the top. A failed accounts query is stated, never rendered as "healthy".
  const accounts = sections.accounts
  let health = ''
  if (!denied) {
    if (accounts.data) health = renderMonitoringHealth(accounts.data, state.now)
    if (accounts.error) {
      health += `<p>${escapeHtml(failureText('accounts', accounts))} Deployment data may be out of date; site uptime checks are separate.</p>`
    }
  }
  patchHtml($('health-warning'), health)
  setHidden($('health-warning'), !health.trim())

  // Undelivered alerts keep the last known state while the alerts query is failing.
  if (denied) { patchHtml($('undelivered'), ''); setHidden($('undelivered'), true) } else if (sections.alerts.data) {
    const alerts = renderUndelivered(sections.alerts.data)
    patchHtml($('undelivered'), alerts)
    setHidden($('undelivered'), !alerts)
  } else if (!sections.alerts.error) setHidden($('undelivered'), true)

  const siteNames = new Map((sections.sites.data ?? []).map((s) => [s.id, s.name]))
  const accountLabels = new Map((accounts.data ?? []).map((a) => [a.id, a.label]))
  const logs = {
    incidents: () => renderIncidents(sections.incidents.data, siteNames, state.now),
    deploys: () => renderDeploys(sections.deploys.data, accountLabels, state.now),
    accounts: () => renderAccounts(accounts.data, state.now),
  }
  for (const [name, build] of Object.entries(logs)) {
    const section = sections[name]
    const container = $(name)
    patchHtml(container, denied ? '' : section.data ? build() : section.status === 'loading' ? loadingHtml(SECTION_LABELS[name]) : '')
    setAttr(container, 'aria-busy', String(section.status === 'loading' && !section.data))
  }
  for (const name of ['incidents', 'deploys', 'accounts', 'alerts']) {
    setNotice(noticeFor(name), denied ? '' : failureText(name, sections[name]), { retry: true })
  }
}

function clearBoard() {
  for (const id of ['sites', 'incidents', 'deploys', 'accounts', 'undelivered', 'health-warning', 'attention-links']) {
    const el = $(id)
    if (!el) continue
    el.textContent = ''
    el.__html = ''
    if (id !== 'sites' && id !== 'incidents' && id !== 'deploys' && id !== 'accounts') el.hidden = true
  }
  clearTimeout(announceTimer) // a pending announcement could name monitors after sign-out
  for (const id of ['load-error', 'incidents-error', 'deploys-error', 'accounts-error', 'alerts-error']) setNotice($(id), '')
  setText($('headline'), 'Loading site status…')
  setText($('detail'), 'Fetching the latest recorded checks.')
  setText($('updated'), 'No successful dashboard fetch yet')
  setText($('refresh-state'), '')
  setText($('site-count'), '')
  setText($('status-announcement'), '')
  for (const id of ['filter-all', 'filter-attention']) setAttr($(id), 'aria-pressed', String(id === 'filter-all'))
  document.body.dataset.tone = 'idle'
  document.title = 'Obsrv'
  for (const id of ['incidents-panel', 'deploys-panel', 'accounts-panel', 'operator-help']) {
    const panel = $(id)
    if (panel) { panel.open = false; panel.__opened = false }
  }
  openKeys.clear()
  pendingHash = ''
  if (location.hash) history.replaceState(null, '', location.pathname + location.search)
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

let screen = null
let announceTimer = null

const view = {
  render(state) {
    const previous = screen
    screen = state.screen
    const onBoard = state.screen === 'board'
    setHidden($('login'), state.screen !== 'signed-out')
    setHidden($('board'), !onBoard)
    setHidden($('auth-pending'), state.screen !== 'signing-out')
    renderLogin(state)
    if (!onBoard) {
      if (previous === 'board') clearBoard() // no monitor rows stay in the DOM after sign-out
      if (state.screen === 'signed-out' && previous !== 'signed-out') $('login-form')?.elements.email?.focus()
      return
    }
    if (previous !== 'board') {
      const hadFocus = $('login')?.contains(document.activeElement)
      renderBoard(state)
      if (hadFocus) { $('headline')?.setAttribute('tabindex', '-1'); $('headline')?.focus() }
    } else renderBoard(state)
    if (pendingHash && !state.refresh.busy && state.refresh.lastAttemptAt != null) {
      const target = revealTarget(pendingHash)
      if (target) {
        pendingHash = ''
        target.scrollIntoView() // retain unresolved links through failed initial loads
      }
    }
    if (state.access === 'denied') {
      const help = $('operator-help')
      if (help && !help.__opened) { help.open = true; help.__opened = true }
    }
  },
  announce(message) {
    const region = $('status-announcement')
    if (!region) return
    // Clear first so repeating the same sentence is announced again.
    region.textContent = ''
    clearTimeout(announceTimer)
    announceTimer = setTimeout(() => { region.textContent = message }, 50)
  },
}

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  global: {
    fetch: (input, init = {}) => fetch(input, {
      ...init,
      signal: AbortSignal.any([
        ...(init.signal ? [init.signal] : []),
        AbortSignal.timeout(20_000),
      ]),
    }),
  },
})
const controller = createController({
  client: supabase,
  view,
  isVisible: () => document.visibilityState !== 'hidden',
})

$('login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = event.currentTarget
  const data = new FormData(form)
  const { ok } = await controller.signIn(data.get('email'), data.get('password'))
  if (ok) form.elements.password.value = ''
})

// Hash links may point into closed <details> (accounts, help, site controls): open them first.
document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null
  if (link) revealTarget(link.getAttribute('href'))
})
window.addEventListener('hashchange', () => {
  pendingHash = ''
  revealTarget(location.hash)
})

document.addEventListener('click', (event) => {
  const control = event.target instanceof Element
    ? event.target.closest('#sign-out, #refresh-now, #filter-all, #filter-attention, [data-action="refresh"]')
    : null
  if (!control) return
  if (control.id === 'sign-out') controller.signOut()
  else if (control.id === 'filter-all') controller.setFilter('all')
  else if (control.id === 'filter-attention') controller.setFilter('attention')
  else if (control.getAttribute('aria-disabled') !== 'true') controller.refresh({ manual: true })
})

document.addEventListener('visibilitychange', () => controller.handleVisibility())
window.addEventListener('online', () => controller.handleOnline())
controller.start()
