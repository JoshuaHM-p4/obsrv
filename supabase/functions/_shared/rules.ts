// Pure decision logic: site state transitions, deployment alerts, token alerts, messages.
// No I/O here, so it runs unchanged under Deno (Edge Function) and Node (tests).

export type SiteStatus = 'unknown' | 'up' | 'down'
export type Transition = 'down' | 'recovered' | null
export type AlertKind = 'site_down' | 'site_recovered' | 'deploy_failed' | 'token_invalid' | 'token_expiring'

export interface AlertDraft {
  kind: AlertKind
  message: string
  deploymentId: string | null
}

export interface SiteState {
  status: SiteStatus
  consecutiveFailures: number
}

/** Down after `failureThreshold` consecutive failures; recovered on the first success after that. */
export function nextSiteState(
  prev: SiteState,
  ok: boolean,
  failureThreshold: number,
): SiteState & { transition: Transition } {
  if (ok) {
    return { status: 'up', consecutiveFailures: 0, transition: prev.status === 'down' ? 'recovered' : null }
  }
  const consecutiveFailures = prev.consecutiveFailures + 1
  if (prev.status !== 'down' && consecutiveFailures >= failureThreshold) {
    return { status: 'down', consecutiveFailures, transition: 'down' }
  }
  return { status: prev.status, consecutiveFailures, transition: null }
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

export function siteDownAlert(site: { name: string; url: string }, error: string | null, failures: number): AlertDraft {
  return {
    kind: 'site_down',
    deploymentId: null,
    message: `🔴 DOWN: ${site.name}\n${site.url}\n${error ?? 'Check failed'}\nFailed ${failures} checks in a row.`,
  }
}

export function siteRecoveredAlert(site: { name: string; url: string }, failingSince: Date | null, now: Date): AlertDraft {
  const downtime = failingSince ? `Down for ${formatDuration(now.getTime() - failingSince.getTime())}.` : 'Back up.'
  return {
    kind: 'site_recovered',
    deploymentId: null,
    message: `✅ RECOVERED: ${site.name}\n${site.url}\n${downtime}`,
  }
}

// ---------------------------------------------------------------------------
// Deployments
// ---------------------------------------------------------------------------

export interface Deployment {
  id: string
  projectName: string
  projectId: string | null
  target: string | null
  state: string
  url: string | null
  inspectorUrl: string | null
  branch: string | null
  commitMessage: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: number // epoch ms
}

/** Failed production deploys older than this are never alerted (e.g. an account re-enabled after months). */
export const DEPLOY_ALERT_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * One alert per production deployment that reached ERROR since the previous poll.
 * The first poll of an account only records history, so adding an account does not replay old failures.
 */
export function deploymentAlerts(
  accountLabel: string,
  deployments: Deployment[],
  previousStates: ReadonlyMap<string, string>,
  firstPoll: boolean,
  now: Date,
): AlertDraft[] {
  if (firstPoll) return []
  return deployments
    .filter((d) =>
      d.target === 'production' &&
      d.state === 'ERROR' &&
      previousStates.get(d.id) !== 'ERROR' &&
      now.getTime() - d.createdAt <= DEPLOY_ALERT_MAX_AGE_MS
    )
    .map((d) => {
      const lines = [`❌ Production deploy failed: ${d.projectName} (${accountLabel})`]
      if (d.branch) lines.push(`Branch: ${d.branch}`)
      if (d.commitMessage) lines.push(`Commit: ${firstLine(d.commitMessage)}`)
      if (d.errorCode || d.errorMessage) lines.push(`Error: ${[d.errorCode, d.errorMessage].filter(Boolean).join(' – ')}`)
      lines.push('The site keeps serving the previous production deployment.')
      if (d.inspectorUrl) lines.push(d.inspectorUrl)
      return { kind: 'deploy_failed' as const, deploymentId: d.id, message: lines.join('\n') }
    })
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0]
  return line.length > 120 ? `${line.slice(0, 117)}...` : line
}

// ---------------------------------------------------------------------------
// Vercel tokens
// ---------------------------------------------------------------------------

export type TokenStatus = 'unknown' | 'valid' | 'invalid'
export type TokenCheck = { valid: false } | { valid: true; expiresAt: Date | null }

export interface TokenState {
  status: TokenStatus
  expiresAt: Date | null
  expiryAlertedAt: Date | null
}

export const TOKEN_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000
export const TOKEN_EXPIRY_REPEAT_MS = 24 * 60 * 60 * 1000

/** Alerts once when a token starts failing, and at most daily during its last week before expiry. */
export function nextTokenState(
  accountLabel: string,
  prev: TokenState,
  check: TokenCheck,
  now: Date,
): TokenState & { alerts: AlertDraft[] } {
  if (!check.valid) {
    const alerts: AlertDraft[] = prev.status === 'invalid' ? [] : [{
      kind: 'token_invalid',
      deploymentId: null,
      message: `⚠️ Vercel token for "${accountLabel}" was rejected (expired or revoked). ` +
        `Deploy tracking for this account is paused; uptime checks continue.\n` +
        `Fix: create a new token in that account, then run\n` +
        `select monitor_private.rotate_vercel_token('${accountLabel}', '<new token>');`,
    }]
    return { status: 'invalid', expiresAt: prev.expiresAt, expiryAlertedAt: prev.expiryAlertedAt, alerts }
  }

  const { expiresAt } = check
  const remaining = expiresAt ? expiresAt.getTime() - now.getTime() : Infinity
  const due = remaining <= TOKEN_EXPIRY_WARNING_MS &&
    (!prev.expiryAlertedAt || now.getTime() - prev.expiryAlertedAt.getTime() >= TOKEN_EXPIRY_REPEAT_MS)
  if (!due || !expiresAt) {
    return { status: 'valid', expiresAt, expiryAlertedAt: prev.expiryAlertedAt, alerts: [] }
  }
  const days = Math.max(0, Math.floor(remaining / 86_400_000))
  return {
    status: 'valid',
    expiresAt,
    expiryAlertedAt: now,
    alerts: [{
      kind: 'token_expiring',
      deploymentId: null,
      message: `⏳ Vercel token for "${accountLabel}" expires in ${days === 0 ? 'less than a day' : `${days} day(s)`} ` +
        `(${expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC). Rotate it with ` +
        `select monitor_private.rotate_vercel_token('${accountLabel}', '<new token>');`,
    }],
  }
}
