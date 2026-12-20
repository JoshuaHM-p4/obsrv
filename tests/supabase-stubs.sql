-- Minimal stand-ins for the parts of a Supabase database the migrations touch,
-- so the migrations and the tick run against real Postgres semantics in PGlite.

create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;

create schema auth;
grant usage on schema auth to anon, authenticated;
create table auth.users (id uuid primary key, email text unique);
create function auth.uid() returns uuid
language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

create schema vault;
create table vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text unique,
  description text,
  secret text not null
);
create view vault.decrypted_secrets as
  select id, name, description, secret, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
returns uuid language sql
as $$ insert into vault.secrets (secret, name, description) values (new_secret, new_name, new_description) returning id $$;
create function vault.update_secret(secret_id uuid, new_secret text default null)
returns void language sql
as $$ update vault.secrets set secret = coalesce(new_secret, secret) where id = secret_id $$;

create schema cron;
create table cron.jobs (jobname text primary key, schedule text not null, command text not null);
create table cron.job_run_details (end_time timestamptz);
create function cron.schedule(job_name text, schedule text, command text)
returns bigint language sql
as $$
  insert into cron.jobs values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command;
  select 1::bigint;
$$;

create schema net;
create table net.requests (url text, body jsonb, headers jsonb, timeout_milliseconds int);
create function net.http_post(
  url text, body jsonb default '{}', params jsonb default '{}',
  headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds int default 2000
) returns bigint language sql
as $$
  insert into net.requests values (url, body, headers, timeout_milliseconds);
  select 1::bigint;
$$;
