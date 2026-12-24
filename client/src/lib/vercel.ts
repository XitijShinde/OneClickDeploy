import { useCallback, useEffect, useState } from "react";

// Whether this browser can deploy to Vercel, and as whom. The token itself
// stays on the server.

export type VercelConnection = {
  connected: boolean;
  accountName?: string;
  serverToken?: boolean; // Using the server's own account, so nothing to disconnect.
  canConnect?: boolean; // False when the server has no Vercel integration set up.
  allowPastedToken?: boolean;
  status?: "connected" | "disconnected" | "expired" | "invalid";
  error?: string;
};

export function useVercel(
  getAccessToken?: () => Promise<string | null>,
  userId?: string | null,
) {
  const [connection, setConnection] = useState<VercelConnection>({ connected: false });
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const token = getAccessToken ? await getAccessToken() : null;
      const response = await fetch("/api/me", {
        credentials: "same-origin",
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      });
      if (response.ok) setConnection((await response.json()) as VercelConnection);
    } catch {
      // The upload still works; deploying will explain if Vercel is missing.
    } finally {
      setLoading(false);
    }
  }, [getAccessToken]);

  useEffect(() => {
    void refresh();
  }, [refresh, userId]);

  const connect = useCallback(
    async (onBeforeRedirect?: () => void) => {
      setError(null);
      setConnecting(true);
      onBeforeRedirect?.();

      try {
        // Bind the upcoming Vercel OAuth redirect to the signed-in Supabase user.
        const token = getAccessToken ? await getAccessToken() : null;
        if (token) {
          const prep = await fetch("/api/auth/vercel/prepare", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
            credentials: "same-origin",
          });
          if (!prep.ok) {
            setConnecting(false);
            setError("Could not start Vercel authorization. Please try again.");
            return;
          }
        }
        window.location.assign("/api/integrations/vercel/install");
      } catch {
        setConnecting(false);
        setError("Could not reach the server to start Vercel authorization.");
      }
    },
    [getAccessToken],
  );

  const disconnect = useCallback(async () => {
    setError(null);
    const token = getAccessToken ? await getAccessToken() : null;
    await fetch("/api/integrations/vercel/disconnect", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ revokeAtProvider: false }),
    }).catch(() => {});
    await refresh();
  }, [getAccessToken, refresh]);

  const savePastedToken = useCallback(
    async (token: string): Promise<string | null> => {
      setError(null);
      try {
        const accessToken = getAccessToken ? await getAccessToken() : null;
        const response = await fetch("/api/integrations/vercel/token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          },
          credentials: "same-origin",
          body: JSON.stringify({ token }),
        });
        if (!response.ok) {
          const data = (await response.json().catch(() => null)) as { error?: string } | null;
          return data?.error ?? "Could not save Vercel token.";
        }
        await refresh();
        return null;
      } catch {
        return "Could not reach the server to save your token.";
      }
    },
    [getAccessToken, refresh],
  );

  return {
    connection,
    loading,
    connecting,
    error,
    setError,
    refresh,
    connect,
    disconnect,
    savePastedToken,
  };
}
