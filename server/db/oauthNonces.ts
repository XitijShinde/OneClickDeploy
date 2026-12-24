import { getSupabaseAdminClient, isSupabaseAdminConfigured } from "./supabaseAdmin.js";
import type { HostingProvider } from "./hostingAccounts.js";

/**
 * Consumes a single-use OAuth nonce atomically so callbacks cannot be replayed
 * across requests or server instances.
 *
 * Returns `true` when the nonce was freshly consumed, or `false` when it was
 * already used (replay detected).
 */
export interface OAuthNonceStore {
  hasConsumed?(nonce: string): Promise<boolean>;
  consume(input: {
    nonce: string;
    userId: string | null;
    provider: HostingProvider;
    expiresAtMs: number;
  }): Promise<boolean>;
}

/**
 * In-memory fallback used in local dev/tests or before migration 003 is applied.
 */
export function createMemoryOAuthNonceStore(): OAuthNonceStore {
  const consumed = new Map<string, number>();

  const prune = () => {
    const now = Date.now();
    for (const [key, exp] of consumed.entries()) {
      if (exp < now) consumed.delete(key);
    }
  };

  return {
    async hasConsumed(nonce) {
      prune();
      return consumed.has(nonce);
    },
    async consume({ nonce, expiresAtMs }) {
      prune();
      if (consumed.has(nonce)) return false;
      consumed.set(nonce, expiresAtMs);
      return true;
    },
  };
}

/**
 * Durable Supabase-backed nonce store backed by public.oauth_nonces (PRIMARY KEY
 * uniqueness guarantees atomic replay protection across multiple instances).
 * Gracefully falls back to in-memory tracking if the table has not yet been
 * migrated (42P01 / PGRST205), so existing Phase 3A flows keep working.
 */
export function createSupabaseOAuthNonceStore(): OAuthNonceStore {
  const fallback = createMemoryOAuthNonceStore();

  return {
    async hasConsumed(nonce) {
      if (!isSupabaseAdminConfigured()) return fallback.hasConsumed!(nonce);
      const client = getSupabaseAdminClient();
      if (!client) return fallback.hasConsumed!(nonce);
      const { data, error } = await client
        .from("oauth_nonces")
        .select("nonce")
        .eq("nonce", nonce)
        .maybeSingle();
      if (error) {
        if (error.code === "42P01" || error.code === "PGRST205") return fallback.hasConsumed!(nonce);
        // Fail closed on unexpected database errors rather than bypassing checks.
        throw new Error("Could not verify OAuth callback state uniqueness.");
      }
      return Boolean(data);
    },

    async consume({ nonce, userId, provider, expiresAtMs }) {
      if (!isSupabaseAdminConfigured()) {
        return fallback.consume({ nonce, userId, provider, expiresAtMs });
      }
      const client = getSupabaseAdminClient();
      if (!client) {
        return fallback.consume({ nonce, userId, provider, expiresAtMs });
      }

      // Opportunistically clean up expired rows without failing the request.
      void client
        .from("oauth_nonces")
        .delete()
        .lt("expires_at", new Date().toISOString())
        .then(() => undefined, () => undefined);

      const { error } = await client.from("oauth_nonces").insert({
        nonce,
        user_id: userId,
        provider,
        expires_at: new Date(expiresAtMs).toISOString(),
      });

      if (!error) return true;

      // PostgreSQL unique_violation => nonce was already consumed (replay!).
      if (error.code === "23505") {
        return false;
      }

      // Table missing before migration 003 is applied manually: fall back safely.
      if (error.code === "42P01" || error.code === "PGRST205") {
        console.warn("public.oauth_nonces not found; falling back to in-memory OAuth replay protection.");
        return fallback.consume({ nonce, userId, provider, expiresAtMs });
      }

      // Fail closed on unexpected database errors rather than risking replay.
      throw new Error("Could not verify OAuth callback uniqueness.");
    },
  };
}
