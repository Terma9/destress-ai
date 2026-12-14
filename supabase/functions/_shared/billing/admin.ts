/**
 * The server-only database client for money data.
 *
 * Billing tables (ai_usage, model_prices, budgets, entitlements …) have RLS
 * on and no policies, and their functions are granted to `service_role`
 * only. A user's login is never enough to read or write them; only code
 * that holds the service role key can, and that key exists only as a secret
 * of the Edge Functions (the same pattern community-publish already uses for
 * the writes users must not do themselves). See docs/decisions.md, 26.
 */
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

let client: SupabaseClient | null = null;

/** One client per function instance; it holds no user session. */
export function adminClient(): SupabaseClient {
  client ??= createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}
