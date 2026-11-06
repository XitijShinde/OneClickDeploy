import { PlanSchema, type Explanation, type Plan } from "../../shared/plan.js";
import { anthropicProviderFrom, defaultProvider, type AiProvider, type CreateMessage } from "./ai/index.js";
import { explainWithAi } from "./ai/explain.js";
import { askAi } from "./ai/recommend.js";
import { collectEvidence } from "./evidence.js";
import { explainWithRules } from "./explain.js";
import { buildPlan, decideWithRules } from "./rules.js";
import { scanProject } from "./scan.js";

export type AiMode = "auto" | "always";
export type ExplainMode = "rules" | "ai";

export type AnalyzeOptions = {
  projectDir: string;
  projectName: string;
  withheldSecretFiles?: string[];
  aiMode?: AiMode; // "auto" asks the AI only when the rules are unsure.
  explain?: ExplainMode; // "ai" spends one extra call on the detailed explanation.
  provider?: AiProvider | null;
  createMessage?: CreateMessage | null; // Anthropic-only shortcut, used by the tests.
  model?: string;
};

function chooseProvider(options: AnalyzeOptions): AiProvider | null {
  if (options.provider !== undefined) return options.provider;
  if (options.createMessage !== undefined) {
    return options.createMessage ? anthropicProviderFrom(options.createMessage, options.model) : null;
  }
  return defaultProvider(options.model);
}

export async function analyzeProject(options: AnalyzeOptions): Promise<Plan> {
  const scan = scanProject(options.projectDir);
  const evidence = collectEvidence(scan, options.projectName);
  const rules = decideWithRules(evidence, scan.files.length);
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
        const result = await askAi(scan, evidence, provider);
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
  if (options.explain !== "ai" || !provider) return plan;

  try {
    const result = await explainWithAi(scan, evidence, plan, rulesExplanation, provider);
    source = "rules+ai";
    calls += result.calls;
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    // If the AI explanation fails any check, the rules explanation stands.
    return toPlan(result.explanation ?? rulesExplanation.explanation);
  } catch (error) {
    console.error("AI explanation failed:", error instanceof Error ? error.message : "unknown error");
    return plan;
  }
}
