import { useEffect, useState } from "react";
import type { Plan } from "../../../shared/plan";
import { TopBar } from "../components/TopBar";
import { Button, ButtonLink, Chip, CopyButton, Icon, LiveDot } from "../components/ui";
import type { DeploymentState, ServiceDeploy } from "../lib/deployment";
import { formatSeconds } from "../lib/screen";

type Props = { deployment: DeploymentState; plan: Plan | null; onDeployAnother: () => void };

const host = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

// Asks the live server for a reply from this browser. "no-cors" means we can't
// read the answer, only that one came back, which is all a health check needs.
function useHealth(url: string | undefined): "checking" | "ok" | "down" {
  const [state, setState] = useState<"checking" | "ok" | "down">("checking");
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    fetch(url, { mode: "no-cors", cache: "no-store", signal: controller.signal })
      .then(() => setState("ok"))
      .catch(() => setState("down"))
      .finally(() => clearTimeout(timer));
    return () => controller.abort();
  }, [url]);
  return state;
}

function setupList(services: ServiceDeploy[], plan: Plan | null): string[] {
  const frontend = services.find((service) => service.role === "frontend" && service.status === "live");
  const backend = services.find((service) => service.role === "backend" && service.status === "live");
  const apiVar = plan?.services.find((service) => service.role === "frontend")?.apiUrlEnvVar;
  const items: string[] = [];
  if (backend) items.push("Copied your backend to a private repo and started it on Render");
  if (frontend) items.push("Built your website on Vercel");
  if (frontend && backend && apiVar) items.push(`Pointed the page at your live server (${apiVar})`);
  if (backend?.detail.includes("accepts requests")) items.push("Allowed only your site to call the server (CORS)");
  return items;
}

export function LiveScreen({ deployment, plan, onDeployAnother }: Props) {
  const live = deployment.services.filter((service) => service.status === "live" && service.url);
  const site = live.find((service) => service.role === "frontend");
  const server = live.find((service) => service.role === "backend");
  const main = site ?? server;
  const health = useHealth(server?.url);
  const took = deployment.startedAt && deployment.finishedAt ? formatSeconds((deployment.finishedAt - deployment.startedAt) / 1000) : null;
  const setup = setupList(deployment.services, plan);
  const [frameLoaded, setFrameLoaded] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar
        step={3}
        title={plan?.projectName ?? deployment.projectName ?? "Your project"}
        meta="Live"
        actions={<Button onClick={onDeployAnother}>Deploy another project</Button>}
      />

      <main className="mx-auto grid w-full max-w-[1320px] flex-1 items-center gap-10 px-8 pb-8 lg:grid-cols-[1fr_1fr]">
        {main?.url && (
          <figure className="animate-floaty rounded-card border border-line bg-surface-1 p-4" aria-label="Preview of your live site">
            <div className="flex items-center gap-3 pb-3">
              <span className="flex gap-1.5" aria-hidden="true">
                <span className="h-3 w-3 rounded-full bg-bad" />
                <span className="h-3 w-3 rounded-full bg-warn" />
                <span className="h-3 w-3 rounded-full bg-accent" />
              </span>
              <span className="flex-1 truncate rounded-full border border-line bg-surface-2 px-3 py-1 font-mono text-xs text-muted">{host(main.url)}</span>
            </div>
            <div className="relative h-[360px] overflow-hidden rounded-row border border-line bg-surface-2">
              {/* Shown until the page loads, and if the site refuses to be framed. */}
              <div className={`absolute inset-0 grid grid-cols-2 gap-3 p-6 ${frameLoaded ? "invisible" : ""}`} aria-hidden="true">
                {[0, 1, 2, 3].map((index) => (
                  <div key={index} className="rounded-row border border-line bg-surface-1 p-4">
                    <span className="block h-2 w-2/3 rounded-full bg-line-strong" />
                    <span className="mt-3 block h-1.5 w-5/6 rounded-full bg-line" />
                  </div>
                ))}
              </div>
              <iframe
                title="Your live site"
                src={main.url}
                sandbox="allow-scripts allow-same-origin allow-forms"
                referrerPolicy="no-referrer"
                onLoad={() => setFrameLoaded(true)}
                className={`absolute inset-0 h-full w-full bg-text transition-opacity ${frameLoaded ? "opacity-100" : "opacity-0"}`}
              />
            </div>
          </figure>
        )}

        <div>
          <Chip tone="ok" className="h-7">
            <LiveDot /> {live.length > 1 ? "Both parts live" : "Live"}
            {took && ` · took ${took}`}
          </Chip>
          <h1 className="mt-5 text-5xl leading-[1.02] font-medium tracking-[-0.03em] lg:text-[72px]">
            Your project is <em className="pr-2 font-serif font-normal text-accent">live.</em>
          </h1>

          {main?.url && (
            <div className="mt-7 flex items-center gap-3 rounded-card bg-text p-4 pl-5 text-ink">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-ink-muted">Your {site ? "site · Vercel" : "server · Render"}</p>
                <p className="truncate font-mono text-[17px]">{host(main.url)}</p>
              </div>
              <CopyButton text={main.url} inverse />
              <ButtonLink href={main.url} look="inverse">
                Open <Icon name="arrow" size={15} />
              </ButtonLink>
            </div>
          )}

          {site?.detail.includes("Deployment Protection") && (
            <p
              role="note"
              className="mt-3 rounded-row border border-warn-line bg-warn-bg px-4 py-3 text-sm text-warn-text"
            >
              Vercel Deployment Protection is on, so visitors may be asked to sign in. Turn off Deployment Protection in your Vercel project settings to make the site public.
            </p>
          )}

          {site && server?.url && (
            <div className="mt-3 flex items-center gap-3 rounded-card border border-line bg-surface-1 p-4 pl-5">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-muted">Your server · Render</p>
                <a href={server.url} target="_blank" rel="noreferrer noopener" className="block truncate font-mono text-[15px] hover:text-accent">
                  {host(server.url)}
                </a>
              </div>
              <HealthChip state={health} />
            </div>
          )}
          {!site && server && <div className="mt-3"><HealthChip state={health} /></div>}

          {deployment.historySaved === false && deployment.persistenceWarning && (
            <p
              role="note"
              className="mt-4 rounded-row border border-warn-line bg-warn-bg px-4 py-3 text-sm text-warn-text"
            >
              {deployment.persistenceWarning}
            </p>
          )}

          {setup.length > 0 && (
            <>
              <p className="mt-7 text-sm text-muted">What we set up for you</p>
              <ul className="mt-2 space-y-2">
                {setup.map((item) => (
                  <li key={item} className="flex items-center gap-3">
                    <Icon name="check" size={15} className="text-accent" />
                    {item}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </main>

      <footer className="border-t border-line">
        <ul className="mx-auto grid w-full max-w-[1320px] gap-4 px-8 py-6 text-sm text-muted md:grid-cols-3">
          <li><span className="font-medium text-text">First visit feels slow?</span> Free servers nap. Give it a minute, then it's quick.</li>
          <li><span className="font-medium text-text">Changed your code?</span> Upload the new zip and deploy again.</li>
          <li><span className="font-medium text-text">Something broke?</span> Deploy again and we'll explain the error and the fix.</li>
        </ul>
      </footer>
    </div>
  );
}

function HealthChip({ state }: { state: "checking" | "ok" | "down" }) {
  if (state === "ok") return <Chip tone="ok">Health check OK</Chip>;
  if (state === "down") return <Chip tone="warn">Not answering yet</Chip>;
  return <Chip>Checking…</Chip>;
}
