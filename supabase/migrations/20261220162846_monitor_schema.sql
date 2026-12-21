-- Uptime + Vercel deployment monitor: tables, RLS, dashboard views, admin helpers.
-- The monitor-tick Edge Function connects as `postgres` (SUPABASE_DB_URL) and bypasses RLS.
-- The dashboard reads through the Data API as `authenticated`, limited to rows for listed operators.

-- ---------------------------------------------------------------------------
-- Operators: auth users allowed to read the dashboard
-- ---------------------------------------------------------------------------
create table public.monitor_operators (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Vercel accounts (one Hobby account = one row). The token lives in Vault.
-- ---------------------------------------------------------------------------
create table public.vercel_accounts (
  id integer generated always as identity primary key,
  label text not null unique,
  token_secret_id uuid not null unique,
  enabled boolean not null default true,
  poll_interval_seconds integer not null default 300 check (poll_interval_seconds >= 60),
  next_poll_at timestamptz not null default now(),
  last_polled_at timestamptz,           -- last successful deployment sync
  last_poll_error text,                 -- null when the last poll succeeded
  token_status text not null default 'unknown' check (token_status in ('unknown', 'valid', 'invalid')),
  token_expires_at timestamptz,
  token_expiry_alerted_at timestamptz,
  created_at timestamptz not null default now()
);

create index vercel_accounts_next_poll_at_idx on public.vercel_accounts (next_poll_at) where enabled;

-- ---------------------------------------------------------------------------
-- Sites: production URLs to probe
-- ---------------------------------------------------------------------------
create table public.sites (
  id integer generated always as identity primary key,
  name text not null,
  url text not null unique check (url ~ '^https?://'),
  account_id integer references public.vercel_accounts (id) on delete set null,
  vercel_project text,                  -- Vercel project name; links deployments to this site
  enabled boolean not null default true,
  interval_seconds integer not null default 60 check (interval_seconds >= 60),
  timeout_ms integer not null default 10000 check (timeout_ms between 1000 and 15000),
  expect_text text,                     -- optional: body must contain this text
  failure_threshold integer not null default 3 check (failure_threshold between 1 and 10),
  status text not null default 'unknown' check (status in ('unknown', 'up', 'down')),
  consecutive_failures integer not null default 0,
  failing_since timestamptz,
  status_changed_at timestamptz,
  last_checked_at timestamptz,
  last_status_code integer,
  last_latency_ms integer,
  last_error text,
  next_check_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index sites_next_check_at_idx on public.sites (next_check_at) where enabled;
create index sites_account_id_idx on public.sites (account_id);

-- ---------------------------------------------------------------------------
-- Check history (one row per probe). Pruned by the retention cron job.
-- ---------------------------------------------------------------------------
create table public.checks (
  id bigint generated always as identity primary key,
  site_id integer not null references public.sites (id) on delete cascade,
  checked_at timestamptz not null default now(),
  ok boolean not null,
  status_code integer,
  latency_ms integer,
  error text
);

create index checks_site_id_checked_at_idx on public.checks (site_id, checked_at desc) include (ok, latency_ms);
create index checks_checked_at_brin_idx on public.checks using brin (checked_at);

-- ---------------------------------------------------------------------------
-- Incidents: one open row per site while it is down
-- ---------------------------------------------------------------------------
create table public.incidents (
  id integer generated always as identity primary key,
  site_id integer not null references public.sites (id) on delete cascade,
  started_at timestamptz not null,
  resolved_at timestamptz,
  cause text
);

create unique index incidents_one_open_per_site_idx on public.incidents (site_id) where resolved_at is null;
create index incidents_site_id_started_at_idx on public.incidents (site_id, started_at desc);

-- ---------------------------------------------------------------------------
-- Deployments seen through the Vercel API
-- ---------------------------------------------------------------------------
create table public.deployments (
  id text primary key,                  -- Vercel deployment uid (dpl_...)
  account_id integer not null references public.vercel_accounts (id) on delete cascade,
  project_name text not null,
  project_id text,
  target text,                          -- 'production' or null (preview)
  state text not null,                  -- READY, ERROR, BUILDING, QUEUED, CANCELED, ...
  url text,
  inspector_url text,
  branch text,
  commit_message text,
  error_code text,
  error_message text,
  created_at timestamptz not null,
  updated_at timestamptz not null default now()
);

create index deployments_account_id_created_at_idx on public.deployments (account_id, created_at desc);
create index deployments_project_created_at_idx on public.deployments (account_id, project_name, created_at desc)
  where target = 'production';

-- ---------------------------------------------------------------------------
-- Alerts outbox: written in the same statement as the state change, sent afterwards, retried on failure
-- ---------------------------------------------------------------------------
create table public.alerts (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('site_down', 'site_recovered', 'deploy_failed', 'token_invalid', 'token_expiring')),
  site_id integer references public.sites (id) on delete cascade,
  account_id integer references public.vercel_accounts (id) on delete cascade,
  deployment_id text,
  message text not null,
  created_at timestamptz not null default now(),
  attempts integer not null default 0,
  last_attempt_at timestamptz,
  sent_at timestamptz,
  last_error text
);

create index alerts_pending_idx on public.alerts (id) where sent_at is null;
create index alerts_site_id_idx on public.alerts (site_id);
create index alerts_account_id_idx on public.alerts (account_id);

-- ---------------------------------------------------------------------------
-- Dashboard views (security_invoker: RLS of the underlying tables applies)
-- ---------------------------------------------------------------------------
create view public.site_overview with (security_invoker = true) as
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
  dep.inspector_url as last_deploy_inspector_url
from public.sites s
left join public.vercel_accounts a on a.id = s.account_id
left join lateral (
  select round(100.0 * count(*) filter (where c.ok) / nullif(count(*), 0), 2) as uptime
  from public.checks c
  where c.site_id = s.id and c.checked_at > now() - interval '24 hours'
) up24 on true
left join lateral (
  select round(100.0 * count(*) filter (where c.ok) / nullif(count(*), 0), 2) as uptime
  from public.checks c
  where c.site_id = s.id and c.checked_at > now() - interval '7 days'
) up7 on true
left join lateral (
  -- oldest first, newest last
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

-- Accounts without the Vault secret id
create view public.account_overview with (security_invoker = true) as
select
  id,
  label,
  enabled,
  last_polled_at,
  last_poll_error,
  token_status,
  token_expires_at
from public.vercel_accounts;

-- ---------------------------------------------------------------------------
-- RLS: operators read everything, nobody writes through the Data API
-- ---------------------------------------------------------------------------
alter table public.monitor_operators enable row level security;
alter table public.vercel_accounts enable row level security;
alter table public.sites enable row level security;
alter table public.checks enable row level security;
alter table public.incidents enable row level security;
alter table public.deployments enable row level security;
alter table public.alerts enable row level security;

revoke all on public.monitor_operators, public.vercel_accounts, public.sites, public.checks,
  public.incidents, public.deployments, public.alerts, public.site_overview, public.account_overview
  from anon, authenticated;

grant select on public.monitor_operators, public.sites, public.checks, public.incidents,
  public.deployments, public.alerts, public.site_overview, public.account_overview
  to authenticated;
-- account_overview reads vercel_accounts as the invoker; only these columns are granted (no token_secret_id).
grant select (id, label, enabled, last_polled_at, last_poll_error, token_status, token_expires_at)
  on public.vercel_accounts to authenticated;

create policy "operators read own membership" on public.monitor_operators
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy "operators read accounts" on public.vercel_accounts
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

create policy "operators read sites" on public.sites
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

create policy "operators read checks" on public.checks
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

create policy "operators read incidents" on public.incidents
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

create policy "operators read deployments" on public.deployments
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

create policy "operators read alerts" on public.alerts
  for select to authenticated
  using (exists (select 1 from public.monitor_operators o where o.user_id = (select auth.uid())));

-- ---------------------------------------------------------------------------
-- Admin helpers for the SQL editor. Private schema: not reachable through the Data API.
-- ---------------------------------------------------------------------------
create schema monitor_private;
revoke all on schema monitor_private from public, anon, authenticated;

create function monitor_private.add_vercel_account(p_label text, p_token text)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_secret_id uuid;
  v_account_id integer;
begin
  v_secret_id := vault.create_secret(p_token, 'vercel_token:' || p_label, 'Vercel API token for account ' || p_label);
  insert into public.vercel_accounts (label, token_secret_id)
  values (p_label, v_secret_id)
  returning id into v_account_id;
  return v_account_id;
end;
$$;

create function monitor_private.rotate_vercel_token(p_label text, p_token text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_secret_id uuid;
begin
  select token_secret_id into v_secret_id from public.vercel_accounts where label = p_label;
  if v_secret_id is null then
    raise exception 'No Vercel account labelled %', p_label;
  end if;
  perform vault.update_secret(v_secret_id, p_token);
  update public.vercel_accounts
  set token_status = 'unknown',
      token_expires_at = null,
      token_expiry_alerted_at = null,
      next_poll_at = now()
  where label = p_label;
end;
$$;

create function monitor_private.remove_vercel_account(p_label text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_secret_id uuid;
begin
  delete from public.vercel_accounts where label = p_label returning token_secret_id into v_secret_id;
  if v_secret_id is null then
    raise exception 'No Vercel account labelled %', p_label;
  end if;
  delete from vault.secrets where id = v_secret_id;
end;
$$;

create function monitor_private.add_operator(p_email text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_user_id uuid;
begin
  select id into v_user_id from auth.users where email = lower(p_email);
  if v_user_id is null then
    raise exception 'No auth user with email % (create the user under Authentication > Users first)', p_email;
  end if;
  insert into public.monitor_operators (user_id) values (v_user_id) on conflict do nothing;
end;
$$;

revoke all on all functions in schema monitor_private from public, anon, authenticated;
