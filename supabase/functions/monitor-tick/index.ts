// Invoked every minute by pg_cron (see supabase/migrations/*_monitor_cron.sql) with the project's
// secret key in the `apikey` header. verify_jwt is off in config.toml; withSupabase checks the key.

import { withSupabase } from 'npm:@supabase/server@1.10.0'
import postgres from 'npm:postgres@3.4.11'
import { notifiersFromEnv } from '../_shared/notify.ts'
import { runTick } from '../_shared/tick.ts'

// Connects as `postgres`: reads Vault-decrypted Vercel tokens and writes past RLS.
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 4, idle_timeout: 20 })

export default {
  fetch: withSupabase({ auth: 'secret' }, async () => {
    const summary = await runTick({
      query: (text, params) => sql.unsafe(text, params as postgres.ParameterOrJSON<never>[]),
      fetch,
      notifiers: notifiersFromEnv((key) => Deno.env.get(key), fetch),
      heartbeatUrl: Deno.env.get('HEARTBEAT_URL'),
    })
    if (summary.errors.length) console.error('monitor-tick errors', summary.errors)
    return Response.json(summary, { status: summary.errors.length ? 500 : 200 })
  }),
}
