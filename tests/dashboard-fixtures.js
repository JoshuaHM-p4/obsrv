// Deterministic test-only dashboard records. Never imported by the shipped frontend.
export const FIXED_NOW = Date.parse('2026-12-22T12:00:00Z')

export function dashboardFixture(now = FIXED_NOW) {
  const names = ['YACHATDAC', 'Pacific Insurance PH', 'First Nations Action Network', 'Imheretravels', 'Imheretravels Admin', 'Proyekto']
  const urls = ['https://yachatdac.com.au/', 'https://pacific-insurance-ph-ten.vercel.app/', 'https://first-nations-action-network.vercel.app/', 'https://imheretravels.com/', 'https://admin.imheretravels.com/', 'https://www.proyekto.tech/']
  const icons = ['favicon.ico', 'icon.svg', 'icon.png', 'icon.png', 'logos/Logo_Red.svg', 'favicon-32.png']
  const sites = names.map((name, i) => ({
    id: i + 1, name, url: urls[i], favicon_url: urls[i] + icons[i], enabled: true, status: 'up',
    status_changed_at: new Date(now - 86_400_000).toISOString(),
    consecutive_failures: 0, failing_since: null,
    last_checked_at: new Date(now - 15_000).toISOString(),
    last_status_code: 200, last_latency_ms: 180 + i * 31, last_error: null,
    account_id: i === 1 ? 1 : null, account_label: i === 1 ? 'pacific' : null,
    vercel_project: i === 1 ? 'pacific-insurance-ph' : null,
    uptime_24h: 100, uptime_7d: 99.98,
    checks_24h: 1440, checks_7d: 10080,
    first_check_24h: new Date(now - 86_400_000 + 30_000).toISOString(),
    first_check_7d: new Date(now - 604_800_000 + 30_000).toISOString(),
    interval_seconds: 60, failure_threshold: 3,
    recent_checks: Array.from({ length: 40 }, (_, j) => ({ at: new Date(now - (40 - j) * 60_000).toISOString(), ok: true, ms: 140 + j * 8 })),
    last_deploy_state: i === 1 ? 'READY' : null,
    last_deploy_at: i === 1 ? new Date(now - 3_600_000).toISOString() : null,
    last_deploy_inspector_url: i === 1 ? 'https://vercel.com/example/pacific/dpl_test' : null,
  }))
  return {
    monitor_operators: [{ user_id: 'operator-test' }],
    site_overview: sites,
    account_overview: [{ id: 1, label: 'pacific', enabled: true, last_polled_at: new Date(now - 60_000).toISOString(), last_poll_error: null, token_status: 'valid', token_expires_at: null, poll_interval_seconds: 300 }],
    incidents: [],
    deployments: Array.from({ length: 15 }, (_, i) => ({ id: `dpl_${i}`, account_id: 1, project_name: 'pacific-insurance-ph', state: 'READY', branch: 'main', commit_message: `Production update ${i + 1}`, created_at: new Date(now - (i + 1) * 3_600_000).toISOString(), inspector_url: 'https://vercel.com/example/pacific/dpl_test' })),
    alerts: [],
  }
}
