import { useEffect, useState } from "react";
import type { Plan } from "../../shared/plan";

export type VercelConnection = {
  connected: boolean;
  accountName?: string;
  isTeam?: boolean;
  teamId?: string | null;
  allowPastedToken?: boolean;
};

export type DeploymentHistoryItem = {
  id: string;
  projectName: string;
  status: "queued" | "building" | "ready" | "error";
  url: string | null;
  error: string | null;
  teamId: string | null;
  createdAt: string;
};

type DeployState =
  | { kind: "idle" }
  | { kind: "starting" }
  | {
      kind: "polling";
      deploymentId: string;
      status: "queued" | "building" | "ready" | "error";
      url: string | null;
      error: string | null;
      reachable?: boolean;
      protectionDetected?: boolean;
    }
  | { kind: "failed"; error: string };

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error ?? `Request failed (${res.status}).`);
  }
  return data as T;
}

export function DeployPanel({
  plan,
  projectId,
  connection,
  onConnectionChange,
  onDeployed,
}: {
  plan: Plan;
  projectId: string;
  connection: VercelConnection;
  onConnectionChange: () => void;
  onDeployed?: () => void;
}) {
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  const [tokenInput, setTokenInput] = useState<string>("");
  const [tokenMessage, setTokenMessage] = useState<string | null>(null);
  const [deploy, setDeploy] = useState<DeployState>({ kind: "idle" });

  useEffect(() => {
    if (deploy.kind !== "polling") return;
    if (deploy.status === "ready" || deploy.status === "error") return;

    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetchJson<{
          status: "queued" | "building" | "ready" | "error";
          url: string | null;
          error: string | null;
          reachable?: boolean;
          protectionDetected?: boolean;
        }>(`/api/deployments/${encodeURIComponent(deploy.deploymentId)}?checkReachable=true`);

        if (cancelled) return;
        setDeploy({
          kind: "polling",
          deploymentId: deploy.deploymentId,
          status: res.status,
          url: res.url,
          error: res.error,
          reachable: res.reachable,
          protectionDetected: res.protectionDetected,
        });
        if (res.status === "ready" || res.status === "error") {
          onDeployed?.();
        }
      } catch (err) {
        if (!cancelled) {
          setDeploy({
            kind: "failed",
            error: err instanceof Error ? err.message : "Could not check deployment status.",
          });
        }
      }
    };

    const timer = window.setInterval(poll, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [deploy, onDeployed]);

  const canDeploy = plan.supported && plan.platform === "vercel";
  if (!canDeploy) return null;

  const startDeploy = async () => {
    setDeploy({ kind: "starting" });
    try {
      const filledEnv = Object.fromEntries(
        Object.entries(envValues).filter(([, v]) => v.trim() !== ""),
      );
      const payload = Object.keys(filledEnv).length > 0 ? { env: filledEnv } : {};

      const { deploymentId } = await fetchJson<{ deploymentId: string }>(
        `/api/projects/${encodeURIComponent(projectId)}/deploy`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      setDeploy({
        kind: "polling",
        deploymentId,
        status: "queued",
        url: null,
        error: null,
      });
      onDeployed?.();
    } catch (err) {
      setDeploy({
        kind: "failed",
        error: err instanceof Error ? err.message : "Deployment failed.",
      });
    }
  };

  const savePastedToken = async () => {
    setTokenMessage(null);
    try {
      await fetchJson<{ ok: boolean }>("/api/integrations/vercel/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: tokenInput }),
      });
      setTokenInput("");
      setTokenMessage("Developer token saved.");
      onConnectionChange();
    } catch (err) {
      setTokenMessage(err instanceof Error ? err.message : "Could not save token.");
    }
  };

  const isRunning =
    deploy.kind === "starting" ||
    (deploy.kind === "polling" && (deploy.status === "queued" || deploy.status === "building"));

  return (
    <section className="mt-10 border border-line bg-sheet px-5 py-6">
      <h2 className="font-display text-2xl font-bold">Deploy to Vercel</h2>
      <p className="mt-2 max-w-2xl text-muted">
        {connection.connected
          ? `Connected as ${connection.accountName ?? "your Vercel account"}.`
          : "Connect your Vercel account to publish this project in one click."}
      </p>

      {!connection.connected ? (
        <div className="mt-5">
          <a
            href="/api/integrations/vercel/install"
            className="inline-block bg-route px-6 py-3 font-medium text-white hover:bg-ink"
          >
            Connect Vercel
          </a>
        </div>
      ) : (
        <>
          {plan.requiredEnvVars.length > 0 && (
            <div className="mt-5 max-w-md space-y-3">
              <p className="text-sm font-medium text-muted">
                Settings your project needs
              </p>
              {plan.requiredEnvVars.map((key) => (
                <div key={key}>
                  <label htmlFor={`env-${key}`} className="block font-mono text-xs text-muted">
                    {key}
                  </label>
                  <input
                    id={`env-${key}`}
                    type="password"
                    autoComplete="off"
                    value={envValues[key] ?? ""}
                    disabled={isRunning}
                    onChange={(e) =>
                      setEnvValues((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                    placeholder={`Value for ${key} (optional)`}
                    className="mt-1 w-full border border-line bg-white px-3 py-2 font-mono text-sm"
                  />
                </div>
              ))}
            </div>
          )}

          <div className="mt-5">
            <button
              type="button"
              onClick={startDeploy}
              disabled={isRunning || !connection.connected || !plan.supported}
              className="cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink disabled:cursor-wait disabled:opacity-60"
            >
              {deploy.kind === "starting"
                ? "Starting deployment…"
                : deploy.kind === "polling" && deploy.status === "queued"
                  ? "Queued on Vercel…"
                  : deploy.kind === "polling" && deploy.status === "building"
                    ? "Building on Vercel…"
                    : "Deploy to Vercel"}
            </button>
          </div>
        </>
      )}

      {connection.allowPastedToken && (
        <div className="mt-5 max-w-md border border-line bg-white p-4 text-sm">
          <p className="text-muted">Developer fallback token</p>
          <div className="mt-2 flex gap-2">
            <input
              type="password"
              autoComplete="off"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste Vercel token"
              className="min-w-0 flex-1 border border-line px-3 py-1.5 font-mono text-sm"
            />
            <button
              type="button"
              onClick={savePastedToken}
              className="cursor-pointer bg-route px-3 py-1.5 font-medium text-white hover:bg-ink"
            >
              Save
            </button>
          </div>
          {tokenMessage && <p className="mt-2 text-xs text-muted">{tokenMessage}</p>}
        </div>
      )}

      {isRunning && <div className="route-line is-moving mt-5 h-1 w-full" aria-hidden="true" />}

      {deploy.kind === "polling" && deploy.status === "ready" && deploy.url && (
        <div className="mt-5 bg-good-soft px-4 py-3 text-good">
          <p className="font-medium">
            Live at{" "}
            <a
              href={deploy.url}
              target="_blank"
              rel="noreferrer"
              className="underline hover:opacity-80"
            >
              {deploy.url}
            </a>
          </p>
          {deploy.protectionDetected && (
            <p className="mt-1 text-sm text-caution">
              Your Vercel project has sign-in protection turned on, so visitors may be asked to log in.
            </p>
          )}
        </div>
      )}

      {deploy.kind === "polling" && deploy.status === "error" && (
        <p role="alert" className="mt-4 font-medium text-bad">
          {deploy.error ?? "Deployment failed on Vercel."}
        </p>
      )}

      {deploy.kind === "failed" && (
        <p role="alert" className="mt-4 font-medium text-bad">
          {deploy.error}
        </p>
      )}
    </section>
  );
}

export function DeploymentHistory({ items }: { items: DeploymentHistoryItem[] }) {
  if (items.length === 0) return null;

  return (
    <section className="mt-14 border-t border-line pt-8">
      <h2 className="font-display text-xl font-bold">Recent deployments</h2>
      <ul className="mt-4 divide-y divide-line border-y border-line">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
            <div>
              <span className="font-mono font-medium">{item.projectName}</span>
              <span className="ml-3 text-muted">
                {new Date(item.createdAt).toLocaleString()}
              </span>
            </div>
            <div className="flex items-center gap-4">
              <span
                className={
                  item.status === "ready"
                    ? "font-medium text-good"
                    : item.status === "error"
                      ? "font-medium text-bad"
                      : "text-muted"
                }
              >
                {item.status}
              </span>
              {item.url && (
                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-route underline hover:text-ink"
                >
                  Open site
                </a>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
