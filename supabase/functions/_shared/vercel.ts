import type { Deployment, TokenCheck } from './rules.ts'

export const VERCEL_API = 'https://api.vercel.com'

/** 401/403 from the Vercel API: the token is expired, revoked, or lacks access. */
export class VercelAuthError extends Error {
  override name = 'VercelAuthError'
}

async function vercelGet(fetchFn: typeof fetch, token: string, path: string): Promise<unknown> {
  const res = await fetchFn(VERCEL_API + path, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel()
    throw new VercelAuthError(`Vercel API returned ${res.status} for ${path}`)
  }
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Vercel API returned ${res.status} for ${path}: ${text.slice(0, 200)}`)
  }
  return res.json()
}

/** GET /v5/user/tokens/current: validity and expiry of the token itself. */
export async function checkToken(fetchFn: typeof fetch, token: string): Promise<TokenCheck> {
  try {
    const body = await vercelGet(fetchFn, token, '/v5/user/tokens/current') as { token?: { expiresAt?: unknown } }
    return { valid: true, expiresAt: toDate(body.token?.expiresAt) }
  } catch (err) {
    if (err instanceof VercelAuthError) return { valid: false }
    throw err
  }
}

/** GET /v7/deployments: newest deployments of the token's personal (Hobby) account. */
export async function listDeployments(fetchFn: typeof fetch, token: string, limit = 20): Promise<Deployment[]> {
  const body = await vercelGet(fetchFn, token, `/v7/deployments?limit=${limit}`) as { deployments?: unknown[] }
  return (body.deployments ?? []).map((raw) => parseDeployment(raw as RawDeployment))
}

interface RawDeployment {
  uid?: string
  id?: string
  name?: string
  projectId?: string
  target?: string | null
  readyState?: string
  state?: string
  url?: string | null
  inspectorUrl?: string | null
  errorCode?: string
  errorMessage?: string
  createdAt?: number | string
  created?: number | string
  meta?: Record<string, unknown>
  gitSource?: { ref?: string }
}

export function parseDeployment(raw: RawDeployment): Deployment {
  const meta = raw.meta ?? {}
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = meta[key]
      if (typeof value === 'string' && value) return value
    }
    return null
  }
  const id = raw.uid ?? raw.id
  if (!id) throw new Error('Vercel deployment without uid')
  return {
    id,
    projectName: raw.name ?? 'unknown',
    projectId: raw.projectId ?? null,
    target: raw.target ?? null,
    state: raw.readyState ?? raw.state ?? 'UNKNOWN',
    url: raw.url ?? null,
    inspectorUrl: raw.inspectorUrl ?? null,
    branch: pick('githubCommitRef', 'gitlabCommitRef', 'bitbucketCommitRef', 'gitCommitRef') ?? raw.gitSource?.ref ?? null,
    commitMessage: pick('githubCommitMessage', 'gitlabCommitMessage', 'bitbucketCommitMessage', 'gitCommitMessage'),
    errorCode: raw.errorCode ?? null,
    errorMessage: raw.errorMessage ?? null,
    createdAt: Number(raw.createdAt ?? raw.created ?? 0),
  }
}

function toDate(value: unknown): Date | null {
  const ms = Number(value)
  return value != null && Number.isFinite(ms) && ms > 0 ? new Date(ms) : null
}
