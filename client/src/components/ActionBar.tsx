import type { Plan } from "../../../shared/plan";
import { hasDeployableBackend } from "../lib/platforms";
import { PrimaryButton, SecondaryButton } from "./shared";

// What you can do once the analysis is finished. Only backends deploy today,
// so a frontend-only project can't be deployed yet and the button says so.

export function ActionBar({ plan, onDeploy, onReset }: { plan: Plan; onDeploy: () => void; onReset: () => void }) {
  const notReady = plan.readiness?.verdict === "not_ready";
  const hasBackend = hasDeployableBackend(plan);
  const canDeploy = plan.supported && !notReady && hasBackend;

  const scrollToFindings = () => {
    document.getElementById("findings")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const tooltip = notReady
    ? "Fix the blockers listed above first."
    : !plan.supported
      ? "We can't deploy every part of this project yet."
      : !hasBackend
        ? "This project has no backend, and deploying frontends isn't wired up yet."
        : "Deploy the backend to Render.";

  return (
    <div className="mt-10">
      <div className="flex flex-wrap items-center gap-3">
        {notReady && <PrimaryButton onClick={scrollToFindings}>Fix blockers first</PrimaryButton>}

        <PrimaryButton onClick={onDeploy} disabled={!canDeploy} title={tooltip}>
          {hasBackend ? "Deploy backend to Render" : "Deploy"}
        </PrimaryButton>

        <SecondaryButton onClick={onReset}>Analyze another project</SecondaryButton>
      </div>

      {canDeploy && (
        <p className="mt-4 max-w-2xl text-sm text-muted">
          The backend is copied to a private repository and built on Render. Deploying the frontend to Vercel isn't
          wired up yet.
        </p>
      )}
    </div>
  );
}
