import { PlanSchema, type Plan } from "../../shared/plan.js";
import { askClaude, defaultCreateMessage, type CreateMessage } from "./claude.js";
import { collectEvidence } from "./evidence.js";
import { buildPlan, decideWithRules } from "./rules.js";
import { scanProject } from "./scan.js";

export type AiMode = "auto" | "always";

export type AnalyzeOptions = {
  projectDir: string;
  projectName: string;
  withheldSecretFiles?: string[];
  aiMode?: AiMode; // "auto" calls Claude only when the rules are unsure.
  createMessage?: CreateMessage | null;
  model?: string;
};

export async function analyzeProject(options: AnalyzeOptions): Promise<Plan> {
  const scan = scanProject(options.projectDir);
  const evidence = collectEvidence(scan, options.projectName);
  const rules = decideWithRules(evidence, scan.files.length);
  const withheld = options.withheldSecretFiles ?? [];
  const createMessage = options.createMessage === undefined ? defaultCreateMessage() : options.createMessage;

  const noClaude = { source: "rules" as const, claudeCalls: 0, inputTokens: 0, outputTokens: 0, cached: false };
  const rulesPlan = (needsReview: boolean, extraWarnings: string[] = [], analysis: Plan["analysis"] = noClaude) =>
    PlanSchema.parse(buildPlan({
      summary: rules.summary,
      projectType: rules.projectType,
      services: rules.services,
      reasons: rules.reasons,
      alternatives: rules.alternatives,
      confidence: needsReview ? "low" : "high",
      warnings: [...rules.warnings, ...extraWarnings],
      needsReview,
      analysis,
    }, evidence, withheld, scan));

  const needsClaude = rules.unclear || options.aiMode === "always";
  if (!needsClaude) return rulesPlan(false);

  if (!createMessage) {
    return rulesPlan(rules.unclear, rules.unclear ? ["AI analysis isn't configured, so this project needs manual review."] : []);
  }

  try {
    const model = options.model ?? process.env.ANALYZER_MODEL ?? "claude-haiku-5-5";
    const result = await askClaude(scan, evidence, createMessage, model);
    const analysis: Plan["analysis"] = {
      source: "rules+claude",
      claudeCalls: result.calls,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cached: false,
    };

    if (!result.submission) {
      const warnings = ["The AI suggestion failed our safety checks and was not used.", ...result.problems];
      return rulesPlan(true, warnings, analysis);
    }

    return PlanSchema.parse(buildPlan({
      summary: result.submission.summary,
      projectType: result.submission.projectType,
      services: result.submission.services,
      reasons: result.submission.reasons,
      alternatives: rules.alternatives,
      confidence: result.submission.confidence,
      warnings: [...rules.warnings, ...result.submission.warnings],
      needsReview: false,
      analysis,
    }, evidence, withheld, scan));
  } catch (error) {
    console.error("Claude analysis failed:", error instanceof Error ? error.message : "unknown error");
    return rulesPlan(rules.unclear, ["AI analysis failed, so this plan comes from the rules only."]);
  }
}
