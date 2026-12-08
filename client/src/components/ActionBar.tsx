import { useState } from "react";
import type { Plan } from "../../../shared/plan";
import { hasDeployableBackend, hasDeployableFrontend } from "../lib/platforms";
import { PrimaryButton, SecondaryButton } from "./shared";

// What you can do once the analysis is finished: type any settings the project
// needs, then deploy the backend to Render and the website to Vercel.

type Props = {
  plan: Plan;
  vercelConnected: boolean;
  onDeploy: (env: Record<string, string>) => void;
  onReset: () => void;
};

// We work these two out during the deploy, so the user is never asked.
function settingsToAsk(plan: Plan): string[] {
  const filledByUs = new Set(["FRONTEND_URL"]);
  if (hasDeployableBackend(plan)) {
    for (const service of plan.services) {
      if (service.apiUrlEnvVar) filledByUs.add(service.apiUrlEnvVar);
    }
  }
  return plan.requiredEnvVars.filter((name) => !filledByUs.has(name));
}

function deployLabel(backend: boolean, website: boolean): string {
  if (backend && website) return "Deploy to Render and Vercel";
  if (website) return "Deploy website to Vercel";
  if (backend) return "Deploy backend to Render";
  return "Deploy";
}

export function ActionBar({ plan, vercelConnected, onDeploy, onReset }: Props) {
  const [values, setValues] = useState<Record<string, string>>({});
  const notReady = plan.readiness?.verdict === "not_ready";
  const backend = hasDeployableBackend(plan);
  const hasFrontend = hasDeployableFrontend(plan);
  const website = hasFrontend && vercelConnected;
  const canDeploy = plan.supported && !notReady && (backend || website);
  const settings = canDeploy ? settingsToAsk(plan) : [];

  const scrollToFindings = () => {
    document.getElementById("findings")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const deploy = () => {
    const filled = settings.map((name) => [name, values[name] ?? ""] as const).filter(([, value]) => value !== "");
    onDeploy(Object.fromEntries(filled));
  };

  const tooltip = notReady
    ? "Fix the blockers listed above first."
    : !plan.supported
      ? "We can't deploy every part of this project yet."
      : !canDeploy
        ? "Connect your Vercel account to deploy this website."
        : undefined;

  return (
    <div className="mt-10">
      {settings.length > 0 && (
        <fieldset className="mb-6 max-w-xl space-y-3">
          <legend className="mb-2 font-medium">Settings your project needs (leave blank to skip)</legend>
          {settings.map((name) => (
            <label key={name} className="block">
              <span className="font-mono text-xs text-muted">{name}</span>
              <input
                type="password"
                autoComplete="off"
                value={values[name] ?? ""}
                onChange={(event) => setValues({ ...values, [name]: event.target.value })}
                className="mt-1 w-full border border-line bg-sheet px-3 py-2 font-mono text-sm"
              />
            </label>
          ))}
        </fieldset>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {notReady && <PrimaryButton onClick={scrollToFindings}>Fix blockers first</PrimaryButton>}

        <PrimaryButton onClick={deploy} disabled={!canDeploy} title={tooltip}>
          {deployLabel(backend, website)}
        </PrimaryButton>

        <SecondaryButton onClick={onReset}>Analyze another project</SecondaryButton>
      </div>

      {hasFrontend && !vercelConnected && (
        <p className="mt-4 max-w-2xl text-sm text-muted">
          The website needs a Vercel account. Use Connect Vercel at the top, then upload your project again.
        </p>
      )}
    </div>
  );
}
