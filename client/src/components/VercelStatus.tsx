import { useEffect, useRef, useState, type FormEvent } from "react";
import type { VercelConnection } from "../lib/vercel";
import { Icon, Spinner } from "./ui";

const PILL =
  "inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line px-4 text-sm transition-colors hover:border-line-strong";

// The connected account as a button. Its menu holds Log out.
function AccountMenu({ label, note, onLogout }: { label: string; note: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={`${PILL} text-muted`}
      >
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />
        <span className="max-w-[200px] truncate">{label}</span>
        <Icon name="chevron" size={13} className={`transition-transform ${open ? "-rotate-90" : "rotate-90"}`} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Vercel account"
          className="absolute top-[48px] right-0 z-30 w-[260px] rounded-card border border-line-strong bg-surface-1 p-3 text-left"
        >
          <p className="text-xs leading-relaxed text-muted">{note}</p>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
            className="mt-3 w-full cursor-pointer rounded-full border border-line bg-surface-2 px-3 py-2 text-sm text-text transition-colors hover:border-line-strong"
          >
            Log out of Vercel
          </button>
        </div>
      )}
    </div>
  );
}

// Which Vercel account websites deploy to. The token itself stays on the server.
export function VercelStatus({
  connection,
  loading = false,
  connecting = false,
  onConnect,
  onDisconnect,
  onSaveToken,
  showSetupHint = false,
}: {
  connection: VercelConnection;
  loading?: boolean;
  connecting?: boolean;
  onConnect?: () => void;
  onDisconnect: () => void;
  onSaveToken?: (token: string) => Promise<string | null>;
  showSetupHint?: boolean;
}) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (loading && !connection.connected) {
    return (
      <span className="inline-flex h-10 items-center gap-2 rounded-full border border-line px-4 text-xs text-muted">
        <Spinner />
        <span>Checking Vercel…</span>
      </span>
    );
  }

  if (connection.connected) {
    return (
      <AccountMenu
        label={`Connected as ${connection.accountName ?? "Vercel"}`}
        note="Websites deploy to this Vercel account. Logging out here doesn't remove any site."
        onLogout={onDisconnect}
      />
    );
  }

  const submitToken = async (event: FormEvent) => {
    event.preventDefault();
    if (!onSaveToken) return;
    setSaving(true);
    setError(null);
    const problem = await onSaveToken(token);
    setSaving(false);
    if (problem) {
      setError(problem);
      return;
    }
    setToken("");
    setPasteOpen(false);
  };

  if (!connection.canConnect && !connection.allowPastedToken && !showSetupHint) return null;

  return (
    <div className="relative flex flex-wrap items-center gap-2">
      {connection.canConnect ? (
        onConnect ? (
          <button
            type="button"
            onClick={onConnect}
            disabled={connecting}
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium whitespace-nowrap text-text transition-colors hover:border-accent disabled:cursor-not-allowed disabled:opacity-60"
          >
            {connecting && <Spinner />}
            <span>{connecting ? "Connecting…" : "Connect Vercel"}</span>
          </button>
        ) : (
          <a
            href="/api/integrations/vercel/install"
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium whitespace-nowrap text-text transition-colors hover:border-accent"
          >
            Connect Vercel
          </a>
        )
      ) : (
        showSetupHint && (
          <button
            type="button"
            onClick={() => {
              setSetupOpen((open) => !open);
              setPasteOpen(false);
            }}
            aria-expanded={setupOpen}
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium whitespace-nowrap text-text transition-colors hover:border-line-strong"
          >
            Connect Vercel
          </button>
        )
      )}

      {connection.allowPastedToken && onSaveToken && (
        <button
          type="button"
          onClick={() => {
            setPasteOpen((open) => !open);
            setSetupOpen(false);
            setError(null);
          }}
          aria-expanded={pasteOpen}
          className={`${PILL} bg-surface-1 text-muted`}
        >
          Paste token
        </button>
      )}

      {setupOpen && !connection.canConnect && (
        <div
          role="dialog"
          aria-label="Vercel integration setup"
          className="absolute top-[48px] right-0 z-30 w-[330px] rounded-card border border-line-strong bg-surface-1 p-4 text-left text-xs leading-relaxed text-muted"
        >
          <p className="font-medium text-text">Vercel sign-in isn&apos;t configured on the server yet.</p>
          <p className="mt-1.5">
            Set <code className="font-mono text-text">VERCEL_INTEGRATION_CLIENT_ID</code>,{" "}
            <code className="font-mono text-text">VERCEL_INTEGRATION_CLIENT_SECRET</code>, and{" "}
            <code className="font-mono text-text">VERCEL_INTEGRATION_SLUG</code> in{" "}
            <code className="font-mono text-text">.env</code>, then restart{" "}
            <code className="font-mono text-text">npm run dev</code>.
          </p>
          <p className="mt-1.5">
            Or set <code className="font-mono text-text">ALLOW_PASTED_TOKEN=true</code> to paste a token here.
          </p>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              onClick={() => setSetupOpen(false)}
              className="cursor-pointer rounded-full border border-line px-3 py-1 text-xs text-muted hover:border-line-strong"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {pasteOpen && connection.allowPastedToken && onSaveToken && (
        <form
          onSubmit={submitToken}
          className="absolute top-[48px] right-0 z-30 w-[300px] rounded-card border border-line-strong bg-surface-1 p-3"
        >
          <label className="block text-xs text-muted">
            Vercel personal access token
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="Paste token…"
              className="mt-1.5 h-9 w-full rounded-row border border-line bg-surface-2 px-3 font-mono text-xs text-text focus:border-accent"
            />
          </label>
          {error && <p className="mt-2 text-xs text-bad-text">{error}</p>}
          <div className="mt-2.5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPasteOpen(false)}
              className="cursor-pointer rounded-full border border-line px-3 py-1 text-xs text-muted hover:border-line-strong"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !token.trim()}
              className="cursor-pointer rounded-full bg-text px-3 py-1 text-xs font-medium text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save token"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
