import { PlanSchema, type Explanation, type Plan } from "../../shared/plan.js";
import { anthropicProviderFrom, defaultProvider, type AiProvider, type CreateMessage } from "./ai/index.js";
import { explainWithAi } from "./ai/explain.js";
import { askAi } from "./ai/recommend.js";
import { collectEvidence } from "./evidence.js";
import { explainWithRules } from "./explain.js";
import { CHECKS, countBySeverity, runReadiness } from "./readiness/index.js";
import { buildPlan, decideWithRules } from "./rules.js";
import { scanProject } from "./scan.js";

export type AiMode = "auto" | "always";
export type ExplainMode = "rules" | "ai";

// Progress for the live stream. The pipeline doesn't know or care who listens.
export type AnalyzeStage = "scan" | "detect" | "readiness";
export type AnalyzeStep = { stage: AnalyzeStage; status: "running" | "done"; detail?: string };
export type OnStep = (step: AnalyzeStep) => void;

export type AnalyzeOptions = {
  projectDir: string;
  projectName: string;
  withheldSecretFiles?: string[];
  aiMode?: AiMode; // "auto" asks the AI only when the rules are unsure.
  explain?: ExplainMode; // "ai" spends one extra call on the detailed explanation.
  provider?: AiProvider | null;
  createMessage?: CreateMessage | null; // Anthropic-only shortcut, used by the tests.
  model?: string;
  aiRoundLimit?: number; // Caps the rounds of the recommendation call.
  onStep?: OnStep; // Called as each stage starts and finishes.
};

// What the rules worked out, in one short line for the live steps.
function detectedParts(evidence: ReturnType<typeof collectEvidence>): string {
  const parts = [
    ...evidence.apps.map((app) => `${app.framework} ${app.role}`),
    evidence.database && evidence.database !== "unknown" ? `${evidence.database} database` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "No deployable app found by the rules";
}

function chooseProvider(options: AnalyzeOptions): AiProvider | null {
  if (options.provider !== undefined) return options.provider;
  if (options.createMessage !== undefined) {
    return options.createMessage ? anthropicProviderFrom(options.createMessage, options.model) : null;
  }
  return defaultProvider(options.model);
}

export async function analyzeProject(options: AnalyzeOptions): Promise<Plan> {
  return (await analyzeProjectInDetail(options)).plan;
}

// Same work, but it also hands back the scan and the evidence it already built,
// so a caller such as the streaming route doesn't have to read the project again.
export type AnalyzeDetail = {
  plan: Plan;
  scan: ReturnType<typeof scanProject>;
  evidence: ReturnType<typeof collectEvidence>;
};

export async function analyzeProjectInDetail(options: AnalyzeOptions): Promise<AnalyzeDetail> {
  const step: OnStep = options.onStep ?? (() => {});

  step({ stage: "scan", status: "running" });
  const scan = scanProject(options.projectDir);
  step({ stage: "scan", status: "done", detail: `Found ${scan.files.length} files` });

  step({ stage: "detect", status: "running" });
  const evidence = collectEvidence(scan, options.projectName);
  const rules = decideWithRules(evidence, scan.files.length);
  step({ stage: "detect", status: "done", detail: detectedParts(evidence) });

  const withheld = options.withheldSecretFiles ?? [];
  const provider = chooseProvider(options);

  let source: Plan["analysis"]["source"] = "rules";
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  // What the plan will say. The rules decide first, and the AI may replace this.
  let decision = {
    summary: rules.summary,
    projectType: rules.projectType,
    services: rules.services,
    reasons: rules.reasons,
    confidence: (rules.unclear ? "low" : "high") as Plan["confidence"],
    warnings: [...rules.warnings],
    needsReview: rules.unclear,
  };

  if (rules.unclear || options.aiMode === "always") {
    if (!provider) {
      if (rules.unclear) decision.warnings.push("AI analysis isn't configured, so this project needs manual review.");
    } else {
      try {
        const result = await askAi(scan, evidence, provider, options.aiRoundLimit);
        source = "rules+ai";
        calls += result.calls;
        inputTokens += result.inputTokens;
        outputTokens += result.outputTokens;

        if (result.submission) {
          decision = {
            summary: result.submission.summary,
            projectType: result.submission.projectType,
            services: result.submission.services,
            reasons: result.submission.reasons,
            confidence: result.submission.confidence,
            warnings: [...rules.warnings, ...result.submission.warnings],
            needsReview: false,
          };
        } else {
          decision.needsReview = true;
          decision.warnings.push("The AI suggestion failed our safety checks and was not used.", ...result.problems);
        }
      } catch (error) {
        console.error("AI analysis failed:", error instanceof Error ? error.message : "unknown error");
        decision.warnings.push("AI analysis failed, so this plan comes from the rules only.");
      }
    }
  }

  // Deploy readiness: deterministic checks over the uploaded code, no tokens.
  step({ stage: "readiness", status: "running" });
  const readiness = runReadiness(scan, evidence, CHECKS, decision.services);
  const counts = countBySeverity(readiness.findings);
  step({
    stage: "readiness",
    status: "done",
    detail: `Ran ${(readiness.checks ?? []).filter((check) => check.status !== "not_applicable").length} checks: ${counts.blockers} blocker${counts.blockers === 1 ? "" : "s"}, ${counts.warnings} warning${counts.warnings === 1 ? "" : "s"}`,
  });

  // Every upload gets the rules explanation, which costs no tokens.
  const rulesExplanation = explainWithRules({
    evidence,
    services: decision.services,
    scan,
    alternatives: rules.alternatives,
  });

  const toPlan = (explanation: Explanation): Plan =>
    PlanSchema.parse(
      buildPlan(
        {
          ...decision,
          alternatives: rules.alternatives,
          explanation,
          readiness,
          analysis: {
            source,
            claudeCalls: calls,
            inputTokens,
            outputTokens,
            cached: false,
            ...(calls > 0 && provider ? { model: provider.name } : {}),
          },
        },
        evidence,
        withheld,
        scan,
      ),
    );

  const plan = toPlan(rulesExplanation.explanation);
  if (options.explain !== "ai" || !provider) return { plan, scan, evidence };

  try {
    const result = await explainWithAi(scan, evidence, plan, rulesExplanation, provider);
    source = "rules+ai";
    calls += result.calls;
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    // If the AI explanation fails any check, the rules explanation stands.
    return { plan: toPlan(result.explanation ?? rulesExplanation.explanation), scan, evidence };
  } catch (error) {
    console.error("AI explanation failed:", error instanceof Error ? error.message : "unknown error");
    return { plan, scan, evidence };
  }
}
