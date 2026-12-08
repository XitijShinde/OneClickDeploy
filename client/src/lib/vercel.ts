import { useCallback, useEffect, useState } from "react";

// Whether this browser can deploy to Vercel, and as whom. The token itself
// stays on the server.

export type VercelConnection = {
  connected: boolean;
  accountName?: string;
  serverToken?: boolean; // Using the server's own account, so nothing to disconnect.
  canConnect?: boolean; // False when the server has no Vercel integration set up.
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

  return { connection, disconnect };
}
