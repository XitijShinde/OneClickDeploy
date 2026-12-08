import type { Plan, Service } from "../../../shared/plan";
import { canDeployTo } from "../lib/platforms";
import { Card, PLATFORM_NAMES, ROLE_NAMES } from "./shared";

// Where each part of the project should run, and why. A platform that isn't
// switched on yet says so plainly. The badge reads the same helper as the
// Deploy button, so the two can't disagree.

const FALLBACK_REASON: Record<Service["platform"], string> = {
  vercel: "Builds the project and serves the finished files.",
  render: "Keeps a server process running so it can answer requests.",
  neon: "Creates the Postgres database and returns a connection URL.",
};

function Tile({ service, reason, live }: { service: Service; reason: string; live: boolean }) {
  const folder = service.rootDirectory === "." ? "project root" : `${service.rootDirectory}/`;

  return (
    <li className={live ? "border-2 border-route bg-route-soft px-4 py-4" : "border border-line bg-page px-4 py-4"}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-display text-lg font-bold">{ROLE_NAMES[service.role]}</p>
        {!live && <span className="bg-caution-soft px-2 py-0.5 text-xs font-medium text-caution">Coming soon</span>}
      </div>

      <p className="mt-1 font-display text-2xl font-extrabold">{PLATFORM_NAMES[service.platform]}</p>
      <p className="mt-2 text-sm text-muted">{reason}</p>
      {service.role !== "database" && <p className="mt-3 font-mono text-xs text-muted">{folder}</p>}
    </li>
  );
}

export function HostingCard({ plan }: { plan: Plan }) {
  const given = plan.explanation?.hostingReasons ?? [];
  const reasonFor = (service: Service) =>
    given.find((option) => option.role === service.role && option.platform === service.platform)?.reason ??
    FALLBACK_REASON[service.platform];

  return (
    <Card title="Where to host it">
      {plan.services.length === 0 ? (
        <p className="text-muted">We couldn't find a part of this project to deploy.</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {plan.services.map((service) => (
            <Tile
              key={`${service.role}-${service.rootDirectory}`}
              service={service}
              reason={reasonFor(service)}
              live={canDeployTo(plan, service.platform)}
            />
          ))}
        </ul>
      )}

      {plan.recommendation.alternatives.length > 0 && (
        <dl className="mt-5 space-y-2">
          {plan.recommendation.alternatives.map((option) => (
            <div key={option.platform} className="sm:grid sm:grid-cols-[8rem_1fr] sm:gap-4">
              <dt className="text-sm text-muted">Also possible</dt>
              <dd className="text-sm">
                <span className="font-medium">{PLATFORM_NAMES[option.platform]}</span> — {option.why}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}
