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

export type ProviderAvailability = {
  provider: HostingProvider;
  oauthSupported: boolean;
  configured: boolean;
  note?: string;
};

export type HostingAccountsResponse = {
  accounts: SafeHostingAccount[];
  providers: ProviderAvailability[];
};

export type DisconnectResponse = {
  ok: boolean;
  localDisconnected: boolean;
  providerRevoked: boolean;
  providerRevokeNote?: string;
  account: SafeHostingAccount | null;
};

export class HostingApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HostingApiError";
    this.status = status;
  }
}

export async function fetchHostingAccounts(
  token: string,
  signal?: AbortSignal,
): Promise<HostingAccountsResponse> {
  const response = await fetch("/api/hosting/accounts", {
    headers: { Authorization: `Bearer ${token}` },
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new HostingApiError(
      body?.error ?? "Could not load your connected accounts.",
      response.status,
    );
  }
  return (await response.json()) as HostingAccountsResponse;
}

export async function prepareVercelReconnect(token: string): Promise<string> {
  const response = await fetch("/api/hosting/accounts/vercel/reconnect", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    credentials: "same-origin",
  });
  const body = (await response.json().catch(() => null)) as {
    installUrl?: string;
    error?: string;
  } | null;
  if (!response.ok || !body?.installUrl) {
    throw new HostingApiError(
      body?.error ?? "Could not start Vercel authorization.",
      response.status,
    );
  }
  return body.installUrl;
}

export async function disconnectVercelAccount(
  token: string,
  revokeAtProvider: boolean,
): Promise<DisconnectResponse> {
  const response = await fetch("/api/hosting/accounts/vercel/disconnect", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    credentials: "same-origin",
    body: JSON.stringify({ revokeAtProvider }),
  });
  const body = (await response.json().catch(() => null)) as
    | (DisconnectResponse & { error?: string })
    | null;
  if (!response.ok || !body) {
    throw new HostingApiError(
      body?.error ?? "Could not disconnect your Vercel account.",
      response.status,
    );
  }
  return body;
}
