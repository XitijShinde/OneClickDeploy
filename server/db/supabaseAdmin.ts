import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let cachedAdmin: SupabaseClient | null = null;
let cachedKey = "";

export function isSupabaseAdminConfigured(): boolean {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return Boolean(url && serviceRoleKey);
}

/**
 * Server-only Supabase client authenticated with SUPABASE_SERVICE_ROLE_KEY.
 *
 * Why privileged access is required:
 *   Browser/authenticated users have SELECT-only RLS access to public.projects
 *   and public.deployments so they cannot fabricate statuses, provider IDs, or
 *   ownership. Only the Express backend writes deployment records after
 *   verifying the caller's Supabase access token and enforcing ownership checks.
 *
 * NEVER import this module from client/ and NEVER expose SUPABASE_SERVICE_ROLE_KEY.
 */
export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceRoleKey) return null;

  const key = `${url}|${serviceRoleKey}`;
  if (!cachedAdmin || cachedKey !== key) {
    cachedAdmin = createClient(url, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedKey = key;
  }
  return cachedAdmin;
}
