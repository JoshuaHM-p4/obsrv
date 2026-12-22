# Obsrv

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The primary users are the project owner and their developer/SRE friend, responsible for knowing whether client websites are available across separate Vercel accounts. They need to check status both at a laptop and on a phone while away from their laptops.

The dashboard is restricted to authorized operators, not a public client status page.

## Product Purpose

Bring website availability, incidents, failed production deployments, and monitoring-account health into one place. Push outage and recovery alerts to Telegram so awareness does not depend on keeping the dashboard or a laptop open.

Success means operators can quickly identify which sites need attention, understand how fresh that evidence is, and compare the current six URLs without excessive desktop scrolling. The confirmed near-term scale is approximately 10–20 monitors.

## Operating Context

- Websites span separate Vercel Hobby accounts. URL-based uptime checks work without account access; deployment tracking requires an authorized account token.
- The operator may control only some Vercel accounts. Missing deployment credentials must not prevent uptime monitoring.
- Telegram is the established alert destination; its setup test was received by the operator.
- The dashboard is hosted at https://obsrv-monitor.vercel.app/ in the owner's personal Vercel account, separate from Pacific Insurance PH's Vercel account.
- GitHub repository: https://github.com/JoshuaHM-p4/obsrv. Pushes to `main` automatically deploy the `dashboard/` directory. Supabase function deployment is separate.
- Scheduled checks and notification delivery run on Supabase independently of the dashboard host and the operator's devices.

## Capabilities and Constraints

### Current implementation

- Static HTML, CSS, and JavaScript dashboard with Supabase email/password sign-in and operator-only data access enforced through row-level security.
- URL checks run every 60 seconds by default. The dashboard fetches updated data every 30 seconds and refreshes on returning to a visible tab. This is polling, not real-time streaming.
- A DOWN alert requires three consecutive failed checks by default. Recovery is recorded on the first successful check after a confirmed outage.
- A successful HTTP check establishes URL availability, not that every application feature or backend dependency works. Optional response-text assertions and suitable health endpoints can provide additional evidence.
- The dashboard shows each site's current status, latest check time, latest response latency, 24-hour and seven-day check-based uptime, and the last 40 checks.
- Incident history, production deployment history, account token status, and undelivered-alert warnings are available.
- Vercel accounts are polled every five minutes by default. A failed production deployment is distinct from a live-site outage: the previous production deployment may remain available.
- Pacific Insurance PH is the first connected Vercel account; the other listed URLs currently have uptime monitoring without connected deployment accounts.
- Account tokens are stored in Supabase Vault. Frontend configuration contains only the project URL and publishable key, never privileged credentials.

### Confirmed design priorities

- Availability and actionable problems come before historical or administrative information.
- Make data freshness and uncertainty understandable; do not label polling as instantaneous or present missing evidence as healthy.
- Allow efficient comparison of the monitored sites without excessive desktop scrolling. The operator specifically rejected the current tall, single-column presentation.
- Keep the dashboard usable on a phone rather than solving desktop density at the expense of mobile access.
- Incident history, deployment history, and account health are secondary to the all-sites overview.

### Open decisions and pending operational work

- The approved frontend follow-up addresses the full critique: quick comparison with progressive disclosure, honest evidence freshness and monitoring states, mobile usability, and clearer recovery guidance. Preserve the incumbent identity, operator access, independent alerts, and existing polling intervals.
- Whether to change the polling intervals or introduce streaming remains undecided. Preserve the existing timing until explicitly changed.
- An external heartbeat for monitoring the monitor itself is pending.
- Additional Vercel accounts can be connected later with their owners' authorization.

## Brand Commitments

- Product name: Obsrv.
- Existing dashboard text uses "Uptime" as its page heading and title; alignment with the product name is an open copy decision, not a second product name.
- No new palette, font choice, logo, or aesthetic direction was approved during initialization.

## Evidence on Hand

- `dashboard/index.html`: sign-in and the main dashboard sections.
- `dashboard/app.js`: authentication, data loading, and the 30-second refresh interval.
- `dashboard/render.js`: site summaries, check histories, incidents, deployments, accounts, and alert-delivery warnings.
- `dashboard/styles.css`: incumbent layout and presentation, not an approved replacement direction.
- `supabase/functions/_shared/`: probe behavior, state transitions, deployment polling, and notification delivery.
- `supabase/migrations/`: database schema, access controls, dashboard views, and schedules.
- `tests/`: deterministic rules and integration coverage; not a substitute for rendered-interface evaluation.
- Current monitored URLs: YACHATDAC, Pacific Insurance PH, First Nations Action Network, Imheretravels, Imheretravels Admin, and Proyekto. Imheretravels Admin is a separate monitor.
- Operator feedback: too much scrolling, excessive per-site height, dissatisfaction with the single-column list, and uncertainty about whether the service is real-time.

## Product Principles

1. Show what needs attention before secondary history and administration.
2. Expose the age and limits of monitoring evidence; distinguish healthy, failing, unknown, and stale information.
3. Support quick comparison at the confirmed near-term scale without unnecessary navigation or scrolling.
4. Keep live-site availability separate from build outcomes and account-credential problems.
5. Preserve independent checks, alerts, authorization, and credential safety through frontend changes.
