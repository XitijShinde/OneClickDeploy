import { useCallback, useEffect, useState } from "react";

// Whether this browser can deploy to Vercel, and as whom. The token itself
// stays on the server.

export type VercelConnection = {
  connected: boolean;
  accountName?: string;
  serverToken?: boolean; // Using the server's own account, so nothing to disconnect.
  canConnect?: boolean; // False when the server has no Vercel integration set up.
  allowPastedToken?: boolean;
};

export function useVercel() {
  const [connection, setConnection] = useState<VercelConnection>({ connected: false });

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/me");
      if (response.ok) setConnection((await response.json()) as VercelConnection);
    } catch {
      // The upload still works; deploying will explain if Vercel is missing.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const disconnect = useCallback(async () => {
    await fetch("/api/integrations/vercel/disconnect", { method: "POST" }).catch(() => {});
    await refresh();
  }, [refresh]);

  const savePastedToken = useCallback(
    async (token: string): Promise<string | null> => {
      try {
        const response = await fetch("/api/integrations/vercel/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
    [refresh],
  );

  return { connection, disconnect, savePastedToken };
}
