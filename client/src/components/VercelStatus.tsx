import type { VercelConnection } from "../lib/vercel";

const BUTTON = "cursor-pointer border border-line bg-sheet px-3 py-1.5 font-medium hover:border-route hover:text-route";

export function VercelStatus({ connection, onDisconnect }: { connection: VercelConnection; onDisconnect: () => void }) {
  if (connection.connected) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-muted">Vercel: {connection.accountName ?? "connected"}</span>
        {!connection.serverToken && (
          <button type="button" onClick={onDisconnect} className={BUTTON}>
            Disconnect
          </button>
        )}
      </div>
    );
  }
  if (!connection.canConnect) return null;
  // Connecting leaves the page, so it is best done before uploading.
  return (
    <a href="/api/integrations/vercel/install" className={`${BUTTON} text-sm`}>
      Connect Vercel
    </a>
  );
}
