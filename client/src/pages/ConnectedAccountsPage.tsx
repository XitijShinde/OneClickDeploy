import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ProviderBadge, formatTimestamp } from "../components/StatusBadge";
import { Button, Card, Chip, LiveDot, Spinner, type ChipTone } from "../components/ui";
import { useAuth } from "../lib/auth";
import {
  HostingApiError,
  disconnectVercelAccount,
  fetchHostingAccounts,
  prepareVercelReconnect,
  type HostingAccountStatus,
  type HostingAccountsResponse,
} from "../lib/hostingAccounts";

const STATUS_BADGE: Record<HostingAccountStatus, { label: string; tone: ChipTone; dot?: "ok" | "warn" | "bad" }> = {
  connected: { label: "Connected", tone: "ok", dot: "ok" },
  disconnected: { label: "Not connected", tone: "neutral" },
  expired: { label: "Expired", tone: "warn", dot: "warn" },
  invalid: { label: "Needs reconnect", tone: "bad", dot: "bad" },
};

export function ConnectedAccountsPage() {
  const { getAccessToken } = useAuth();
  const [data, setData] = useState<HostingAccountsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [dbUnavailable, setDbUnavailable] = useState(false);
  const [busyAction, setBusyAction] = useState<"connect" | "disconnect" | "revoke" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const result = await fetchHostingAccounts(token, signal);
        setData(result);
        setDbUnavailable(false);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof HostingApiError && err.status === 503) {
          setDbUnavailable(true);
        }
        setError(err instanceof Error ? err.message : "Could not load your connected accounts.");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [getAccessToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleConnect = async () => {
    setError(null);
    setNotice(null);
    setBusyAction("connect");
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Please sign in again before connecting Vercel.");
      const installUrl = await prepareVercelReconnect(token);
      window.location.assign(installUrl);
    } catch (err) {
      setBusyAction(null);
      setError(err instanceof Error ? err.message : "Could not start Vercel authorization.");
    }
  };

  const handleDisconnect = async (revokeAtProvider: boolean) => {
    setError(null);
    setNotice(null);
    setBusyAction(revokeAtProvider ? "revoke" : "disconnect");
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Please sign in again.");
      const result = await disconnectVercelAccount(token, revokeAtProvider);
      if (result.providerRevokeNote) {
        setNotice(result.providerRevokeNote);
      } else if (revokeAtProvider && result.providerRevoked) {
        setNotice("Vercel was disconnected locally and its integration configuration was revoked on Vercel.");
      } else {
        setNotice("Vercel was disconnected from your OneClick Deploy account. The integration may remain installed in your Vercel dashboard.");
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect your Vercel account.");
    } finally {
      setBusyAction(null);
    }
  };

  const vercelAccount = data?.accounts.find((account) => account.provider === "vercel") ?? null;
  const vercelProvider = data?.providers.find((provider) => provider.provider === "vercel") ?? null;
  const renderProvider = data?.providers.find((provider) => provider.provider === "render") ?? null;
  const vercelStatus: HostingAccountStatus = vercelAccount?.status ?? "disconnected";
  const badge = STATUS_BADGE[vercelStatus];

  return (
    <main className="mx-auto flex w-full max-w-[920px] flex-1 flex-col gap-6 px-5 py-8 sm:px-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/dashboard" className="text-sm text-muted transition-colors hover:text-text">
            ← Back to dashboard
          </Link>
          <h1 className="mt-2 text-2xl font-medium tracking-tight text-text sm:text-3xl">
            Connected Accounts
          </h1>
          <p className="mt-1 text-sm text-muted">
            Manage hosting accounts linked to your OneClick Deploy profile. Connections persist across logout and restarts.
          </p>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-row border px-4 py-3 text-sm ${
            dbUnavailable
              ? "border-warn-line bg-warn-bg text-warn-text"
              : "border-bad-line bg-bad-bg text-bad-text"
          }`}
        >
          <span>
            {dbUnavailable
              ? `${error} Complete the Phase 3A database and encryption setup, then restart the server.`
              : error}
          </span>
          <Button onClick={() => void load()} className="h-8 px-3 text-xs">
            Retry
          </Button>
        </div>
      )}

      {notice && (
        <p
          role="status"
          className="rounded-row border border-line-strong bg-surface-2 px-4 py-3 text-sm text-text"
        >
          {notice}
        </p>
      )}

      {loading ? (
        <div className="space-y-4">
          <div className="h-48 animate-pulse rounded-card border border-line bg-surface-1" />
          <div className="h-36 animate-pulse rounded-card border border-line bg-surface-1" />
        </div>
      ) : (
        <div className="space-y-4">
          {/* Vercel */}
          <Card className="p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2.5">
                  <ProviderBadge provider="vercel" />
                  <Chip tone={badge.tone}>
                    {badge.dot && <LiveDot tone={badge.dot} />}
                    <span>{badge.label}</span>
                  </Chip>
                </div>
                <h2 className="mt-3 text-lg font-medium text-text">
                  {vercelAccount?.accountName && vercelStatus !== "disconnected"
                    ? vercelAccount.accountName
                    : "Vercel hosting account"}
                </h2>
                <p className="mt-1 text-sm text-muted">
                  {vercelStatus === "connected"
                    ? `Authorized${vercelAccount?.isTeam ? " team" : " personal"} account used for frontend deployments. Tokens are encrypted at rest and never returned to the browser.`
                    : vercelStatus === "expired"
                      ? "Your Vercel authorization has expired. Reconnect below to continue deploying frontends."
                      : vercelStatus === "invalid"
                        ? "Your stored Vercel credentials are invalid or were revoked. Reconnect below to restore deployments."
                        : "Connect your Vercel account via OAuth so OneClick Deploy can deploy your frontends directly to your account."}
                </p>
              </div>
            </div>

            {vercelAccount?.lastError && vercelStatus !== "connected" && (
              <p className="mt-4 rounded-row border border-warn-line bg-warn-bg px-3.5 py-2.5 text-xs text-warn-text">
                {vercelAccount.lastError}
              </p>
            )}

            {vercelAccount && (
              <dl className="mt-4 grid gap-3 border-t border-line pt-4 text-xs sm:grid-cols-3">
                <div>
                  <dt className="text-dim">Account type</dt>
                  <dd className="mt-0.5 font-mono text-text">
                    {vercelAccount.isTeam ? "Team" : "Personal"}
                  </dd>
                </div>
                <div>
                  <dt className="text-dim">Connected</dt>
                  <dd className="mt-0.5 font-mono text-muted">
                    {formatTimestamp(vercelAccount.connectedAt)}
                  </dd>
                </div>
                <div>
                  <dt className="text-dim">Last used</dt>
                  <dd className="mt-0.5 font-mono text-muted">
                    {formatTimestamp(vercelAccount.lastUsedAt)}
                  </dd>
                </div>
              </dl>
            )}

            <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-line pt-4">
              {vercelStatus === "connected" ? (
                <>
                  <Button
                    onClick={() => void handleConnect()}
                    disabled={busyAction !== null || !vercelProvider?.configured}
                  >
                    {busyAction === "connect" && <Spinner />}
                    <span>Reconnect</span>
                  </Button>
                  <Button
                    onClick={() => void handleDisconnect(false)}
                    disabled={busyAction !== null}
                  >
                    {busyAction === "disconnect" && <Spinner />}
                    <span>Disconnect locally</span>
                  </Button>
                  <Button
                    onClick={() => void handleDisconnect(true)}
                    disabled={busyAction !== null}
                    className="border-bad-line text-bad-text hover:border-bad"
                  >
                    {busyAction === "revoke" && <Spinner />}
                    <span>Disconnect &amp; revoke on Vercel</span>
                  </Button>
                </>
              ) : (
                <Button
                  look="primary"
                  onClick={() => void handleConnect()}
                  disabled={busyAction !== null || !vercelProvider?.configured}
                >
                  {busyAction === "connect" && <Spinner />}
                  <span>{vercelStatus === "expired" || vercelStatus === "invalid" ? "Reconnect Vercel" : "Connect Vercel"}</span>
                </Button>
              )}

              {!vercelProvider?.configured && (
                <span className="text-xs text-warn-text">
                  Vercel OAuth is not configured on the server.
                </span>
              )}
            </div>

            {vercelStatus === "connected" && (
              <p className="mt-3 text-xs text-dim">
                “Disconnect locally” clears encrypted tokens stored by OneClick Deploy. “Disconnect &amp; revoke on Vercel” also calls Vercel&apos;s DELETE /v1/integrations/configuration endpoint to remove the integration installation.
              </p>
            )}
          </Card>

          {/* Render (existing supported backend provider; per-user OAuth future) */}
          <Card className="p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ProviderBadge provider="render" />
                <Chip tone={renderProvider?.configured ? "ok" : "neutral"}>
                  {renderProvider?.configured ? "Active (platform)" : "Planned OAuth"}
                </Chip>
              </div>
            </div>
            <h2 className="mt-3 text-lg font-medium text-text">Render backend hosting</h2>
            <p className="mt-1 text-sm text-muted">
              {renderProvider?.note ??
                "Backend deployments currently use the existing Render integration. Per-user Render OAuth connections will be added in a future phase."}
            </p>
          </Card>
        </div>
      )}
    </main>
  );
}
