import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

export type AuthUser = {
  id: string;
  email: string | null;
  name: string;
  avatarUrl: string | null;
  providers: string[];
};

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey = "";

export function isSupabaseAuthConfigured(): boolean {
  const url = process.env.SUPABASE_URL?.trim();
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
  return Boolean(url && anonKey);
}

function getClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;

  const key = `${url}|${anonKey}`;
  if (!cachedClient || cachedConfigKey !== key) {
    cachedClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedConfigKey = key;
  }
  return cachedClient;
}

function toAuthUser(user: User): AuthUser {
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const fullName =
    (typeof meta.full_name === "string" && meta.full_name.trim()) ||
    (typeof meta.name === "string" && meta.name.trim()) ||
    (user.email ? user.email.split("@")[0] : "Developer");
  const avatarUrl =
    (typeof meta.avatar_url === "string" && meta.avatar_url.trim()) ||
    (typeof meta.picture === "string" && meta.picture.trim()) ||
    null;
  const providers = Array.isArray(user.app_metadata?.providers)
    ? user.app_metadata.providers.filter((item): item is string => typeof item === "string")
    : typeof user.app_metadata?.provider === "string"
      ? [user.app_metadata.provider]
      : [];

  return {
    id: user.id,
    email: user.email ?? null,
    name: fullName,
    avatarUrl,
    providers,
  };
}

/**
 * Verifies a Supabase access token server-side with Supabase Auth.
 * Never logs the token or raw error details.
 */
export async function verifySupabaseToken(token: string): Promise<AuthUser | null> {
  const client = getClient();
  if (!client || !token) return null;

  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) return null;
    return toAuthUser(data.user);
  } catch {
    return null;
  }
}
