import type { Plan, Service } from "../../../shared/plan";
import { Command, PLATFORM_NAMES, PathList, PurposeList, ROLE_NAMES, Section } from "./shared";

// Everything the analyzer worked out, in full. These are the sections from the
// first version of the page, now below the three cards.

function ServiceRoute({ service }: { service: Service }) {
  const folder = service.rootDirectory === "." ? "Project root" : `${service.rootDirectory}/`;
  const isDatabase = service.role === "database";

  return (
    <li className="border-t border-line py-6">
      <div className="grid grid-cols-[minmax(0,max-content)_minmax(1.5rem,1fr)_auto] items-center gap-3 sm:grid-cols-[8rem_1fr_auto] sm:gap-4">
        <div>
          <p className="font-display text-xl font-bold">{ROLE_NAMES[service.role]}</p>
          {!isDatabase && <p className="text-sm text-muted">{folder}</p>}
        </div>
        <div className="route-line h-1" aria-hidden="true" />
        <p className="bg-route px-3 py-1.5 font-display text-lg font-bold text-white sm:px-4 sm:text-2xl">
          {PLATFORM_NAMES[service.platform]}
        </p>
      </div>
      {!isDatabase && (
        <dl className="mt-4 space-y-1">
          <Command label="Install" value={service.installCommand} />
          <Command label="Build" value={service.buildCommand} />
          <Command label="Start" value={service.startCommand} />
          <Command label="Output" value={service.outputDirectory} />
        </dl>
      )}
    </li>
  );
}

export function DetailSections({ plan }: { plan: Plan }) {
  const explanation = plan.explanation;
  const tokens = plan.analysis.inputTokens + plan.analysis.outputTokens;

  return (
    <>
      <Section title="The commands each part needs">
        {plan.services.length > 0 ? (
          <ul className="border-b border-line">
            {plan.services.map((service) => (
              <ServiceRoute key={`${service.role}-${service.rootDirectory}`} service={service} />
            ))}
          </ul>
        ) : (
          <p className="text-muted">We couldn't find a part of this project to deploy.</p>
        )}
      </Section>

      {plan.recommendation.reasons.length > 0 && (
        <Section title="Why we recommend this">
          <ul className="max-w-3xl list-disc space-y-1 pl-5">
            {plan.recommendation.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </Section>
      )}

      {explanation && explanation.stack.length > 0 && (
        <Section title="What this project is built with">
          <ul className="max-w-3xl divide-y divide-line border-y border-line">
            {explanation.stack.map((group) => (
              <li key={group.category} className="py-2 sm:grid sm:grid-cols-[9rem_1fr] sm:gap-4">
                <span className="text-sm text-muted">{group.category}</span>
                <span className="font-medium">{group.items.join(", ")}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {explanation && explanation.reasoning.length > 0 && (
        <Section title="How we worked this out" lead="Each step names the files it is based on.">
          <ol className="max-w-3xl space-y-5">
            {explanation.reasoning.map((step, index) => (
              <li key={step.title} className="grid grid-cols-[2rem_1fr] gap-3">
                <span className="font-display text-xl font-bold text-route">{index + 1}</span>
                <div>
                  <p className="font-display text-lg font-bold">{step.title}</p>
                  <p className="mt-1 text-muted">{step.detail}</p>
                  <PathList paths={step.files} />
                </div>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {explanation && explanation.deploymentSteps.length > 0 && (
        <Section title="Deploy in this order" lead="Each step needs something from the step before it.">
          <ol className="max-w-3xl space-y-5">
            {explanation.deploymentSteps.map((step, index) => (
              <li key={step.title} className="grid grid-cols-[2rem_1fr] gap-3">
                <span className="font-display text-xl font-bold text-route">{index + 1}</span>
                <div>
                  <p className="font-display text-lg font-bold">{step.title}</p>
                  <p className="mt-1 text-muted">{step.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </Section>
      )}

      {explanation && explanation.risks.length > 0 && (
        <Section title="What could still break" lead="These pass a build but fail in the browser.">
          <ul className="max-w-3xl space-y-2">
            {explanation.risks.map((risk) => (
              <li key={risk} className="border-l-4 border-caution bg-caution-soft px-4 py-2 text-caution">{risk}</li>
            ))}
          </ul>
        </Section>
      )}

      {explanation && explanation.rejected.length > 0 && (
        <Section title="What we ruled out">
          <dl className="max-w-3xl divide-y divide-line border-y border-line">
            {explanation.rejected.map((option) => (
              <div key={option.option} className="py-2 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
                <dt className="font-medium">{option.option}</dt>
                <dd className="text-muted">{option.why}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}

      {plan.requiredEnvVars.length > 0 && (
        <Section title="Environment variables to set" lead="Your code uses these, so add their values when you deploy.">
          <ul className="flex flex-wrap gap-2">
            {plan.requiredEnvVars.map((name) => (
              <li key={name} className="bg-route-soft px-2.5 py-1 font-mono text-sm">{name}</li>
            ))}
          </ul>
        </Section>
      )}

      {plan.warnings.length > 0 && (
        <Section title="Check before deploying">
          <ul className="max-w-3xl space-y-2">
            {plan.warnings.map((warning) => (
              <li key={warning} className="border-l-4 border-caution bg-caution-soft px-4 py-2 text-caution">{warning}</li>
            ))}
          </ul>
        </Section>
      )}

      {explanation && (explanation.files.length > 0 || explanation.folders.length > 0) && (
        <details className="mt-12 border-t border-line pt-4">
          <summary className="cursor-pointer font-medium">What each file and folder is for</summary>
          {explanation.folders.length > 0 && (
            <div className="mt-4">
              <h3 className="mb-2 font-display text-lg font-bold">Folders</h3>
              <PurposeList items={explanation.folders} />
            </div>
          )}
          {explanation.files.length > 0 && (
            <div className="mt-6">
              <h3 className="mb-2 font-display text-lg font-bold">Files</h3>
              <PurposeList items={explanation.files} />
            </div>
          )}
        </details>
      )}

      <details className="mt-8 border-t border-line pt-4">
        <summary className="cursor-pointer font-medium">What we found in your project</summary>
        <ul className="mt-3 max-w-3xl list-disc space-y-1 pl-5 text-muted">
          {plan.evidence.map((line) => <li key={line}>{line}</li>)}
        </ul>
        <p className="mt-3 text-sm text-muted">
          {plan.analysis.cached
            ? "This zip was analyzed before, so the saved result used no AI tokens."
            : tokens === 0
              ? "The analysis used no AI tokens."
              : `The analysis used ${tokens.toLocaleString()} AI tokens${plan.analysis.model ? ` with ${plan.analysis.model}` : ""}.`}
        </p>
      </details>
    </>
  );
}
