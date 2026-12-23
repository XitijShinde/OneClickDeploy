import { useRef, useState, type DragEvent } from "react";
import { VercelStatus } from "../components/VercelStatus";
import { Button, Chip, Icon, Logo } from "../components/ui";
import { useDeploymentHistory, type DeploymentHistoryItem } from "../lib/deployment";
import { SAMPLES, loadSample } from "../lib/samples";
import type { VercelConnection } from "../lib/vercel";

type Props = {
  error: string | null;
  connection?: VercelConnection;
  onDisconnect?: () => void;
  onSaveToken?: (token: string) => Promise<string | null>;
  onOpenDeployment?: (id: string) => void;
  onFile: (file: File) => void;
};

const STEPS = [
  ["Upload", "a zip of your project"],
  ["Check", "what breaks after deploy"],
  ["Deploy", "to Vercel and Render"],
  ["Understand", "every log, in plain words"],
];

const STATUS_TONE = { live: "ok", failed: "bad", running: "neutral" } as const;

export function UploadScreen({
  error,
  connection = { connected: false },
  onDisconnect = () => {},
  onSaveToken,
  onOpenDeployment,
  onFile,
}: Props) {
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const { items: history } = useDeploymentHistory();

  const trySample = async (id: string) => {
    setLoading(id);
    setSampleError(null);
    try {
      onFile(await loadSample(id));
    } catch {
      setSampleError("That sample couldn't be loaded. Try another one.");
      setLoading(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="relative mx-auto flex w-full max-w-[1200px] items-center justify-between gap-4 px-8 py-5">
        <Logo />
        <div className="flex items-center gap-3">
          {history.length > 0 && onOpenDeployment && (
            <Button onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen}>
              Recent deploys ({history.length})
            </Button>
          )}
          <VercelStatus connection={connection} onDisconnect={onDisconnect} onSaveToken={onSaveToken} showSetupHint />
        </div>
        {historyOpen && history.length > 0 && onOpenDeployment && (
          <HistoryPopover
            items={history}
            onSelect={(id) => {
              setHistoryOpen(false);
              onOpenDeployment(id);
            }}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </header>

      <main className="mx-auto grid w-full max-w-[1200px] flex-1 items-center gap-14 px-8 py-6 lg:grid-cols-[1fr_1fr]">
        <div>
          <span className="inline-block rounded-full border border-line px-3 py-1 font-mono text-[11px] tracking-[0.12em] text-muted">
            FINAL-YEAR PROJECT · BETA
          </span>
          <h1 className="mt-6 text-5xl leading-[1.02] font-medium tracking-[-0.03em] lg:text-[64px]">
            Your project,
            <br />
            <em className="pr-1 font-serif font-normal text-accent">live</em> in
            one click.
          </h1>
          <p className="mt-6 max-w-[460px] text-lg leading-relaxed text-muted">
            Drop a zip. We read the code, catch what breaks after localhost,
            pick the right host for each part and deploy it. Explained in plain
            words.
          </p>

          <DropZone onFile={onFile} />
          {(error || sampleError) && (
            <p role="alert" className="mt-3">
              <Chip tone="bad">{error ?? sampleError}</Chip>
            </p>
          )}

          <div className="mt-4 flex items-center gap-3">
            <span className="text-sm text-muted">or</span>
            <div className="flex h-12 flex-1 items-center gap-3 rounded-full border border-line bg-surface-1 pr-1.5 pl-4">
              <Icon name="link" className="text-dim" />
              <input
                disabled
                aria-label="GitHub link (coming soon)"
                placeholder="Paste a GitHub link"
                className="min-w-0 flex-1 bg-transparent text-sm text-muted placeholder:text-dim disabled:cursor-not-allowed"
              />
              <Button
                disabled
                title="Importing from GitHub isn't built yet. Upload a zip instead."
              >
                Coming soon
              </Button>
            </div>
          </div>

          <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted">
            <li className="flex items-center gap-2">
              <Icon name="lock" size={14} className="text-accent" />
              .env files are never read
            </li>
            <li className="flex items-center gap-2">
              <Icon name="trash" size={14} className="text-accent" />
              Zip deleted within an hour
            </li>
            <li className="flex items-center gap-2">
              <Icon name="check" size={14} className="text-accent" />
              Nothing goes live until you click Deploy
            </li>
          </ul>

          <div className="mt-6 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-sm text-muted">No project handy?</span>
            {SAMPLES.map((sample) => (
              <Button
                key={sample.id}
                onClick={() => trySample(sample.id)}
                disabled={loading !== null}
                className="h-9 px-3.5"
              >
                {loading === sample.id ? "Loading…" : sample.label}
              </Button>
            ))}
          </div>
        </div>

        <FlowCard />
      </main>

      <footer className="border-t border-line">
        <ol className="mx-auto grid w-full max-w-[1200px] gap-4 px-8 py-6 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map(([verb, rest], index) => (
            <li key={verb} className="text-sm text-muted">
              <span className="font-mono text-accent">0{index + 1}</span>{" "}
              <span className="font-medium text-text">{verb}</span> {rest}
            </li>
          ))}
        </ol>
      </footer>
    </div>
  );
}

function DropZone({ onFile }: { onFile: (file: File) => void }) {
  const input = useRef<HTMLInputElement | null>(null);
  const [over, setOver] = useState(false);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const file = event.dataTransfer.files[0];
    if (file) onFile(file);
  };

  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      className={`mt-8 flex items-center gap-4 rounded-card border border-dashed bg-surface-1 p-5 transition-colors ${over ? "border-accent" : "border-line-strong"}`}
    >
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-row bg-text text-ink">
        <Icon name="upload" size={20} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {over ? "Drop it to start" : "Drop your project zip here"}
        </p>
        <p className="text-sm text-muted">or click to browse · up to 100 MB</p>
      </div>
      <Button look="primary" onClick={() => input.current?.click()}>
        Choose zip
      </Button>
      <input
        ref={input}
        type="file"
        accept=".zip,application/zip"
        className="sr-only"
        aria-label="Choose a project zip"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onFile(file);
          event.target.value = "";
        }}
      />
    </div>
  );
}

// The idea in one picture: one zip, two hosts.
function FlowCard() {
  return (
    <section
      aria-label="How a project is split"
      className="hidden rounded-card border border-line bg-surface-1 p-8 lg:block"
    >
      <div className="flex items-center justify-between font-mono text-xs text-muted">
        <span>your-project.zip</span>
        <span className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-muted" />
          about 10 seconds
        </span>
      </div>

      <div className="relative mx-auto mt-6 h-[250px] w-[440px]">
        <svg
          viewBox="0 0 440 250"
          className="absolute inset-0"
          aria-hidden="true"
          fill="none"
        >
          <path
            d="M130 125 C 220 125, 220 34, 314 34"
            strokeWidth="1.6"
            strokeDasharray="4 4"
            className="animate-flow stroke-accent"
          />
          <path
            d="M130 125 C 220 125, 220 214, 314 214"
            strokeWidth="1.6"
            strokeDasharray="4 4"
            className="animate-flow stroke-muted"
          />
        </svg>
        <div
          className="absolute top-[78px] left-[32px] flex h-[94px] w-[98px] animate-breathe flex-col justify-center gap-2 rounded-[24px] bg-text px-5"
          aria-hidden="true"
        >
          <span className="h-1.5 w-12 rounded-full bg-ink" />
          <span className="h-1.5 w-9 rounded-full bg-ink-muted" />
          <span className="h-1.5 w-10 rounded-full bg-ink-muted" />
        </div>
        <Host
          className="top-[4px] border-accent"
          label="Frontend"
          host="Vercel"
          hostClass="text-accent"
        />
        <Host
          className="top-[184px] border-line-strong"
          label="Backend"
          host="Render"
          hostClass="text-muted"
        />
      </div>

      <p className="mt-8 text-[26px] leading-snug font-medium tracking-tight">
        “Works on my laptop”{" "}
        <span className="text-dim">is not a deployment strategy.</span>
      </p>
    </section>
  );
}

function Host({
  className,
  label,
  host,
  hostClass,
}: {
  className: string;
  label: string;
  host: string;
  hostClass: string;
}) {
  return (
    <div
      className={`absolute right-0 flex h-[60px] w-[122px] flex-col items-center justify-center rounded-row border bg-surface-1 ${className}`}
    >
      <span className="text-sm">{label}</span>
      <span className={`font-mono text-xs ${hostClass}`}>→ {host}</span>
    </div>
  );
}

function HistoryPopover({
  items,
  onSelect,
  onClose,
}: {
  items: DeploymentHistoryItem[];
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <section
      aria-label="Recent deployments"
      className="absolute top-[74px] right-8 z-30 w-full max-w-[420px] rounded-card border border-line-strong bg-surface-1 p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Recent deployments</h2>
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer text-xs text-muted hover:text-text"
        >
          Close
        </button>
      </div>
      <ul className="max-h-[300px] space-y-2 overflow-y-auto pr-1">
        {items.map((item) => {
          const url =
            item.services.find((s) => s.role === "frontend")?.url ??
            item.services.find((s) => s.url)?.url;
          return (
            <li
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-row border border-line bg-surface-2 px-3.5 py-2.5 transition-colors hover:border-line-strong"
            >
              <button
                type="button"
                onClick={() => onSelect(item.id)}
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <p className="truncate text-sm font-medium">{item.projectName}</p>
                <p className="truncate font-mono text-xs text-muted">
                  {new Date(item.startedAt).toLocaleString()}
                </p>
              </button>
              <div className="flex shrink-0 items-center gap-2">
                {url && (
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="rounded-full border border-line px-2.5 py-1 text-xs text-text transition-colors hover:border-line-strong"
                  >
                    Open site
                  </a>
                )}
                <Chip tone={STATUS_TONE[item.status]}>{item.status}</Chip>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
