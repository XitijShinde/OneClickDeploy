import { decryptString, encryptString, parseEncryptionKey } from "../deploy/crypto.js";
import { sanitizeErrorSummary } from "./status.js";
import { getSupabaseAdminClient, isSupabaseAdminConfigured } from "./supabaseAdmin.js";

export type HostingProvider = "vercel" | "render";
export type HostingAccountStatus = "connected" | "disconnected" | "expired" | "invalid";

export type SafeHostingAccount = {
  id: string;
  userId: string;
  provider: HostingProvider;
  providerAccountId: string | null;
  accountName: string;
  installationId: string | null;
  teamId: string | null;
  isTeam: boolean;
  tokenExpiresAt: string | null;
  status: HostingAccountStatus;
  lastError: string | null;
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DecryptedHostingCredentials = {
  account: SafeHostingAccount;
  accessToken: string;
  refreshToken: string | null;
};

export type UpsertConnectedAccountInput = {
  userId: string;
  provider: HostingProvider;
  providerAccountId: string | null;
  accountName: string;
  installationId: string | null;
  teamId: string | null;
  isTeam: boolean;
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt: number | null; // epoch ms or null if non-expiring
};

export type UpdateTokensInput = {
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt: number | null;
};

export interface HostingAccountsRepository {
  isConfigured(): boolean;
  upsertConnectedAccount(input: UpsertConnectedAccountInput): Promise<SafeHostingAccount>;
  listSafeAccounts(userId: string): Promise<SafeHostingAccount[]>;
  getSafeAccount(userId: string, provider: HostingProvider): Promise<SafeHostingAccount | null>;
  getDecryptedCredentials(
    userId: string,
    provider: HostingProvider,
  ): Promise<DecryptedHostingCredentials | null>;
  updateTokens(
    userId: string,
    provider: HostingProvider,
    tokens: UpdateTokensInput,
  ): Promise<SafeHostingAccount | null>;
  markStatus(
    userId: string,
    provider: HostingProvider,
    status: HostingAccountStatus,
    lastError?: string | null,
  ): Promise<SafeHostingAccount | null>;
  touchLastUsed(userId: string, provider: HostingProvider): Promise<void>;
  disconnectAccount(userId: string, provider: HostingProvider): Promise<SafeHostingAccount | null>;
  withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  tryAcquireRefreshLease?(userId: string, provider: HostingProvider, leaseMs?: number): Promise<boolean>;
  releaseRefreshLease?(userId: string, provider: HostingProvider): Promise<void>;
  hasOtherUserWithInstallation?(installationId: string, excludeUserId: string): Promise<boolean>;
}

const SAFE_COLUMNS = [
  "id",
  "user_id",
  "provider",
  "provider_account_id",
  "account_name",
  "installation_id",
  "team_id",
  "is_team",
  "token_expires_at",
  "status",
  "last_error",
  "connected_at",
  "disconnected_at",
  "last_used_at",
  "created_at",
  "updated_at",
].join(",");

type DbSafeRow = {
  id: string;
  user_id: string;
  provider: HostingProvider;
  provider_account_id: string | null;
  account_name: string;
  installation_id: string | null;
  team_id: string | null;
  is_team: boolean;
  token_expires_at: string | null;
  status: HostingAccountStatus;
  last_error: string | null;
  connected_at: string | null;
  disconnected_at: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
};

type DbCredentialRow = DbSafeRow & {
  encrypted_access_token: string | null;
  encrypted_refresh_token: string | null;
};

function mapSafeRow(row: DbSafeRow): SafeHostingAccount {
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    accountName: row.account_name,
    installationId: row.installation_id,
    teamId: row.team_id,
    isTeam: row.is_team,
    tokenExpiresAt: row.token_expires_at,
    status: row.status,
    lastError: row.last_error,
    connectedAt: row.connected_at,
    disconnectedAt: row.disconnected_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isHostingAccountsConfigured(): boolean {
  if (!isSupabaseAdminConfigured()) return false;
  try {
    parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY);
    return true;
  } catch {
    return false;
  }
}

export function createSupabaseHostingAccountsRepository(
  getKey: () => Buffer = () => parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY),
): HostingAccountsRepository {
  const locks = new Map<string, Promise<unknown>>();

  const requireClient = () => {
    const client = getSupabaseAdminClient();
    if (!client) throw new Error("Hosting accounts database is not configured.");
    return client;
  };

  return {
    isConfigured: isHostingAccountsConfigured,

    async upsertConnectedAccount(input) {
      const client = requireClient();
      const key = getKey();
      const encryptedAccessToken = encryptString(input.accessToken, key);
      const encryptedRefreshToken = input.refreshToken
        ? encryptString(input.refreshToken, key)
        : null;
      const nowIso = new Date().toISOString();

      const { data, error } = await client
        .from("hosting_accounts")
        .upsert(
          {
            user_id: input.userId,
            provider: input.provider,
            provider_account_id: input.providerAccountId?.slice(0, 200) ?? null,
            account_name: input.accountName.trim().slice(0, 200) || "Connected account",
            installation_id: input.installationId?.slice(0, 200) ?? null,
            team_id: input.teamId?.slice(0, 200) ?? null,
            is_team: input.isTeam,
            encrypted_access_token: encryptedAccessToken,
            encrypted_refresh_token: encryptedRefreshToken,
            token_expires_at:
              input.tokenExpiresAt !== null ? new Date(input.tokenExpiresAt).toISOString() : null,
            status: "connected",
            last_error: null,
            connected_at: nowIso,
            disconnected_at: null,
          },
          { onConflict: "user_id,provider" },
        )
        .select(SAFE_COLUMNS)
        .single();

      if (error || !data) throw new Error("Failed to save hosting account connection.");
      return mapSafeRow(data as unknown as DbSafeRow);
    },

    async listSafeAccounts(userId) {
      const client = requireClient();
      const { data, error } = await client
        .from("hosting_accounts")
        .select(SAFE_COLUMNS)
        .eq("user_id", userId)
        .order("provider", { ascending: true });

      if (error) throw new Error("Failed to load connected accounts.");
      return ((data ?? []) as unknown as DbSafeRow[]).map(mapSafeRow);
    },

    async getSafeAccount(userId, provider) {
      const client = requireClient();
      const { data, error } = await client
        .from("hosting_accounts")
        .select(SAFE_COLUMNS)
        .eq("user_id", userId)
        .eq("provider", provider)
        .maybeSingle();

      if (error) throw new Error("Failed to load connected account.");
      return data ? mapSafeRow(data as unknown as DbSafeRow) : null;
    },

    async getDecryptedCredentials(userId, provider) {
      const client = requireClient();
      const { data, error } = await client
        .from("hosting_accounts")
        .select(`${SAFE_COLUMNS},encrypted_access_token,encrypted_refresh_token`)
        .eq("user_id", userId)
        .eq("provider", provider)
        .maybeSingle();

      if (error) throw new Error("Failed to load hosting credentials.");
      if (!data) return null;

      const row = data as unknown as DbCredentialRow;
      if (row.status !== "connected" || !row.encrypted_access_token) {
        return null;
      }

      try {
        const key = getKey();
        const accessToken = decryptString(row.encrypted_access_token, key);
        const refreshToken = row.encrypted_refresh_token
          ? decryptString(row.encrypted_refresh_token, key)
          : null;
        return { account: mapSafeRow(row), accessToken, refreshToken };
      } catch {
        // Ciphertext tampered or encryption key rotated: mark invalid and require reconnect.
        await this.markStatus(
          userId,
          provider,
          "invalid",
          "Stored credentials could not be verified. Please reconnect your account.",
        ).catch(() => {});
        return null;
      }
    },

    async updateTokens(userId, provider, tokens) {
      const client = requireClient();
      const key = getKey();
      const encryptedAccessToken = encryptString(tokens.accessToken, key);
      const updatePayload: Record<string, unknown> = {
        encrypted_access_token: encryptedAccessToken,
        token_expires_at:
          tokens.tokenExpiresAt !== null ? new Date(tokens.tokenExpiresAt).toISOString() : null,
        status: "connected",
        last_error: null,
      };
      if (tokens.refreshToken !== undefined) {
        updatePayload.encrypted_refresh_token = tokens.refreshToken
          ? encryptString(tokens.refreshToken, key)
          : null;
      }

      const { data, error } = await client
        .from("hosting_accounts")
        .update(updatePayload)
        .eq("user_id", userId)
        .eq("provider", provider)
        .select(SAFE_COLUMNS)
        .maybeSingle();

      if (error) throw new Error("Failed to update refreshed credentials.");
      return data ? mapSafeRow(data as unknown as DbSafeRow) : null;
    },

    async markStatus(userId, provider, status, lastError = null) {
      const client = requireClient();
      const sanitizedError = lastError ? sanitizeErrorSummary(lastError) : null;
      const clearSecrets = status === "disconnected" || status === "invalid";
      const updatePayload: Record<string, unknown> = {
        status,
        last_error: sanitizedError,
        ...(clearSecrets
          ? {
              encrypted_access_token: null,
              encrypted_refresh_token: null,
              token_expires_at: null,
            }
          : {}),
        ...(status === "disconnected" ? { disconnected_at: new Date().toISOString() } : {}),
      };

      const { data, error } = await client
        .from("hosting_accounts")
        .update(updatePayload)
        .eq("user_id", userId)
        .eq("provider", provider)
        .select(SAFE_COLUMNS)
        .maybeSingle();

      if (error) throw new Error("Failed to update hosting account status.");
      return data ? mapSafeRow(data as unknown as DbSafeRow) : null;
    },

    async touchLastUsed(userId, provider) {
      const client = requireClient();
      await client
        .from("hosting_accounts")
        .update({ last_used_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("provider", provider);
    },

    async disconnectAccount(userId, provider) {
      return this.markStatus(userId, provider, "disconnected", null);
    },

    async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve();
      const next = prev.then(
        () => fn(),
        () => fn(),
      );
      locks.set(key, next);
      try {
        return await next;
      } finally {
        if (locks.get(key) === next) locks.delete(key);
      }
    },

    async tryAcquireRefreshLease(userId, provider, leaseMs = 30_000) {
      const client = requireClient();
      const nowIso = new Date().toISOString();
      const untilIso = new Date(Date.now() + leaseMs).toISOString();
      const { data, error } = await client
        .from("hosting_accounts")
        .update({ refresh_locked_until: untilIso })
        .eq("user_id", userId)
        .eq("provider", provider)
        .or(`refresh_locked_until.is.null,refresh_locked_until.lt.${nowIso}`)
        .select("id")
        .maybeSingle();

      // Column not yet migrated (before 003_phase3_deployment_management.sql):
      // fall back gracefully to in-process lock serialization.
      if (error) {
        if (error.code === "42703" || error.code === "PGRST204") return true;
        return false;
      }
      return Boolean(data);
    },

    async releaseRefreshLease(userId, provider) {
      const client = requireClient();
      await client
        .from("hosting_accounts")
        .update({ refresh_locked_until: null })
        .eq("user_id", userId)
        .eq("provider", provider);
    },

    async hasOtherUserWithInstallation(installationId, excludeUserId) {
      if (!installationId) return false;
      const client = requireClient();
      const { data, error } = await client
        .from("hosting_accounts")
        .select("id")
        .eq("installation_id", installationId)
        .neq("user_id", excludeUserId)
        .limit(1);
      // Fail closed: if we cannot confirm it is not shared, treat as shared.
      if (error) return true;
      return Boolean(data && data.length > 0);
    },
  };
}
