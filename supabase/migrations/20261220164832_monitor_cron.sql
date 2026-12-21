-- Schedules. Requires two Vault secrets, created once per project (see README):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<secret key named "default">', 'monitor_secret_key');

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- Every minute: probe due sites, poll due Vercel accounts, send pending alerts.
select cron.schedule(
  'monitor-tick',
  '* * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/monitor-tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'monitor_secret_key')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- Daily at 03:17 UTC: prune history.
select cron.schedule(
  'monitor-retention',
  '17 3 * * *',
  $$
  delete from public.checks where checked_at < now() - interval '30 days';
  delete from public.alerts where sent_at < now() - interval '90 days';
  delete from cron.job_run_details where end_time < now() - interval '7 days';
  $$
);
