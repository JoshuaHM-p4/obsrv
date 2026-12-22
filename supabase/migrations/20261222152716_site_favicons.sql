-- Explicit icon URLs support sites whose favicon is not at /favicon.ico.
alter table public.sites add column favicon_url text
  check (favicon_url is null or favicon_url ~ '^https?://');

-- Append the field without changing existing columns, grants or operator-only RLS.
create or replace view public.site_overview with (security_invoker = true) as
select
  s.id,
  s.name,
  s.url,
  s.enabled,
  s.status,
  s.status_changed_at,
  s.consecutive_failures,
  s.failing_since,
  s.last_checked_at,
  s.last_status_code,
  s.last_latency_ms,
  s.last_error,
  a.label as account_label,
  s.vercel_project,
  up24.uptime as uptime_24h,
  up7.uptime as uptime_7d,
  recent.ticks as recent_checks,
  dep.state as last_deploy_state,
  dep.created_at as last_deploy_at,
  dep.inspector_url as last_deploy_inspector_url,
  s.interval_seconds,
  s.failure_threshold,
  s.account_id,
  up24.checks as checks_24h,
  up7.checks as checks_7d,
  up24.first_at as first_check_24h,
  up7.first_at as first_check_7d,
  s.favicon_url
from public.sites s
left join public.vercel_accounts a on a.id = s.account_id
left join lateral (
  select
    round(100.0 * count(*) filter (where c.ok) / nullif(count(*), 0), 2) as uptime,
    count(*) as checks,
    min(c.checked_at) as first_at
  from public.checks c
  where c.site_id = s.id and c.checked_at > now() - interval '24 hours'
) up24 on true
left join lateral (
  select
    round(100.0 * count(*) filter (where c.ok) / nullif(count(*), 0), 2) as uptime,
    count(*) as checks,
    min(c.checked_at) as first_at
  from public.checks c
  where c.site_id = s.id and c.checked_at > now() - interval '7 days'
) up7 on true
left join lateral (
  select coalesce(jsonb_agg(jsonb_build_object('at', r.checked_at, 'ok', r.ok, 'ms', r.latency_ms) order by r.checked_at), '[]'::jsonb) as ticks
  from (
    select c.checked_at, c.ok, c.latency_ms
    from public.checks c
    where c.site_id = s.id
    order by c.checked_at desc
    limit 40
  ) r
) recent on true
left join lateral (
  select d.state, d.created_at, d.inspector_url
  from public.deployments d
  where d.account_id = s.account_id
    and d.project_name = s.vercel_project
    and d.target = 'production'
  order by d.created_at desc
  limit 1
) dep on true;
