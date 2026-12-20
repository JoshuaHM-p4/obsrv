export const USER_AGENT = 'vercel-uptime-monitor/1.0 (+uptime check)'

export interface ProbeTarget {
  url: string
  timeoutMs: number
  expectText: string | null
}

export interface ProbeResult {
  ok: boolean
  statusCode: number | null
  latencyMs: number
  error: string | null
}

/** GET the URL (following redirects). Up = final status 2xx/3xx and, if set, `expectText` in the body. */
export async function probe(fetchFn: typeof fetch, target: ProbeTarget): Promise<ProbeResult> {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  try {
    const res = await fetchFn(target.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(target.timeoutMs),
      headers: { 'user-agent': USER_AGENT, 'cache-control': 'no-cache' },
    })
    const latencyMs = elapsed()
    if (res.status < 200 || res.status >= 400) {
      await res.body?.cancel()
      // Vercel platform errors (paused/disabled deployments, missing deployments) carry this header.
      const vercelError = res.headers.get('x-vercel-error')
      return { ok: false, statusCode: res.status, latencyMs, error: `HTTP ${res.status}${vercelError ? ` ${vercelError}` : ''}` }
    }
    if (target.expectText) {
      const body = await res.text()
      if (!body.includes(target.expectText)) {
        return { ok: false, statusCode: res.status, latencyMs, error: `Response does not contain "${target.expectText}"` }
      }
    } else {
      await res.body?.cancel()
    }
    return { ok: true, statusCode: res.status, latencyMs, error: null }
  } catch (err) {
    const error = err instanceof Error && err.name === 'TimeoutError'
      ? `Timed out after ${target.timeoutMs} ms`
      : `Request failed: ${err instanceof Error ? err.message : String(err)}`
    return { ok: false, statusCode: null, latencyMs: elapsed(), error }
  }
}
