import type { VercelConnection } from "../lib/vercel";

const PILL = "inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line px-4 text-sm transition-colors hover:border-line-strong";

// Which Vercel account websites deploy to. The token itself stays on the server.
export function VercelStatus({ connection, onDisconnect }: { connection: VercelConnection; onDisconnect: () => void }) {
  if (connection.connected) {
    if (connection.serverToken) {
      return (
        <span className={`${PILL} cursor-default text-muted hover:border-line`}>
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />
          Vercel ready
        </span>
      );
    }
    return (
      <button type="button" onClick={onDisconnect} className={PILL} title="Disconnect your Vercel account">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />
        Vercel: {connection.accountName ?? "connected"}
      </button>
    );
  }
  if (!connection.canConnect) return null;
  // Connecting leaves the page, so it is best done before uploading.
  return (
    <a href="/api/integrations/vercel/install" className={PILL}>
      Connect Vercel
    </a>
  );
}
