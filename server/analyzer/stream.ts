import { PlanSchema, type Plan } from "../../shared/plan.js";
import { enrichPlan } from "./ai/enrich.js";
import { defaultProvider, mockEnabled, mockProvider, type AiProvider } from "./ai/index.js";
import { streamProjectSummary } from "./ai/summarize.js";
import { analyzeProjectInDetail, type AnalyzeOptions, type AnalyzeStage } from "./analyze.js";
import { LIMITS } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { scanProject } from "./scan.js";

// Runs one analysis and reports it as a sequence of events. The route turns
// these into Server-Sent Events; the tests just collect them in an array.

// The pipeline reports scan, detect and readiness. The stream adds the stages
// it owns itself: unpacking the zip, the explanation, and the AI fallback note.
export type StreamStage = AnalyzeStage | "extract" | "explain" | "ai";
export type StreamStep = { stage: StreamStage; status: "running" | "done"; detail?: string };

export type StreamEvent =
  | { event: "step"; data: StreamStep }
  | { event: "explanation_delta"; data: { text: string } }
  | { event: "readiness"; data: NonNullable<Plan["readiness"]> }
  | { event: "plan"; data: { plan: Plan } }
  | { event: "error"; data: { message: string } };

export type Emit = (event: StreamEvent) => void;

export type StreamOptions = Omit<AnalyzeOptions, "onStep" | "explain"> & {
  fileCount?: number; // From the upload, so the extract step can report it.
  aiProvider?: AiProvider | null; // The provider for the summary and enrichment.
  signal?: AbortSignal; // Aborted when the browser goes away.
  timeoutMs?: number; // How long one AI call may take.
};

const FRIENDLY_ERROR = "We couldn't finish analyzing this project. Try uploading it again.";

function timeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} took longer than ${Math.round(ms / 1000)} seconds.`)), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// The provider for the plan itself is never the mock: an offline demo shows
// real rule-based results instead of an invented recommendation.
function pickProviders(options: StreamOptions) {
  if (options.aiProvider !== undefined) {
    return { forText: options.aiProvider, forPlan: options.provider ?? options.aiProvider };
  }
  const live = defaultProvider(options.model);
  return mockEnabled() ? { forText: mockProvider(), forPlan: null } : { forText: live, forPlan: live };
}

export async function streamAnalysis(options: StreamOptions, emit: Emit): Promise<Plan | null> {
  const { forText, forPlan } = pickProviders(options);
  const aborted = () => options.signal?.aborted === true;
  const limitMs = options.timeoutMs ?? LIMITS.aiTimeoutMs;

  try {
    emit({
      event: "step",
      data: {
        stage: "extract",
        status: "done",
        detail: options.fileCount ? `Unpacked ${options.fileCount} files` : "Unpacked the zip",
      },
    });

    // The rules run first and always produce a plan, with no AI.
    const detail = await analyzeProjectInDetail({
      ...options,
      provider: forPlan,
      aiRoundLimit: 1, // Leaves room in the 2-call budget for the explanation.
      onStep: (step) => emit({ event: "step", data: step }),
    });
    let plan = detail.plan;
    if (aborted()) return plan;

    let callsLeft = LIMITS.aiCallsPerUpload - plan.analysis.claudeCalls;
    let aiUnavailable = !forText || callsLeft <= 0;
    let summary = "";
    let inputTokens = plan.analysis.inputTokens;
    let outputTokens = plan.analysis.outputTokens;
    let calls = plan.analysis.claudeCalls;

    // 1. The beginner-friendly explanation, streamed as it is written.
    if (forText && callsLeft > 0) {
      emit({ event: "step", data: { stage: "explain", status: "running" } });
      try {
        const result = await timeout(
          streamProjectSummary(
            detail.scan,
            detail.evidence,
            plan,
            forText,
            (text) => emit({ event: "explanation_delta", data: { text } }),
            options.signal,
          ),
          limitMs,
          "The explanation",
        );
        summary = result.text;
        calls += 1;
        callsLeft -= 1;
        inputTokens += result.inputTokens;
        outputTokens += result.outputTokens;
        emit({ event: "step", data: { stage: "explain", status: "done", detail: "Explanation written" } });
      } catch (error) {
        console.error("Streamed explanation failed:", error instanceof Error ? error.message : "unknown error");
        aiUnavailable = true;
        emit({ event: "step", data: { stage: "explain", status: "done", detail: "Explanation unavailable" } });
      }
    }

    if (summary && plan.explanation) {
      plan = PlanSchema.parse({
        ...plan,
        explanation: { ...plan.explanation, plainSummary: summary.slice(0, 600) },
      });
    }

    // 2. One JSON call that adds plain explanations and hosting reasons.
    if (forText && callsLeft > 0 && !aborted()) {
      try {
        const result = await timeout(enrichPlan(plan, forText), limitMs, "The extra explanations");
        calls += result.calls;
        inputTokens += result.inputTokens;
        outputTokens += result.outputTokens;
        if (result.problems.length === 0) plan = result.plan;
        else aiUnavailable = true;
      } catch (error) {
        console.error("Enrichment failed:", error instanceof Error ? error.message : "unknown error");
        aiUnavailable = true;
      }
    }

    if (aiUnavailable) {
      emit({
        event: "step",
        data: { stage: "ai", status: "done", detail: "AI unavailable, showing rule-based results" },
      });
    }

    plan = PlanSchema.parse({
      ...plan,
      analysis: {
        ...plan.analysis,
        source: calls > 0 ? "rules+ai" : "rules",
        claudeCalls: Math.min(calls, 4),
        inputTokens,
        outputTokens,
        ...(calls > 0 && forText ? { model: forText.name } : {}),
      },
    });

    // Readiness and the plan are always sent, with or without the AI.
    if (plan.readiness) emit({ event: "readiness", data: plan.readiness });
    emit({ event: "plan", data: { plan } });
    return plan;
  } catch (error) {
    console.error("Streaming analysis failed:", error instanceof Error ? error.message : "unknown error");
    emit({ event: "error", data: { message: FRIENDLY_ERROR } });
    return null;
  }
}

export type SummaryOptions = {
  projectDir: string;
  aiProvider?: AiProvider | null; // Tests pass one; otherwise MOCK_AI or the configured key.
  signal?: AbortSignal;
  timeoutMs?: number;
};

// A saved plan can lack the plain explanation, because the AI was unavailable
// the first time. This writes only that part, with one AI call, and returns the
// plan with it added. Everything else in the saved plan is kept as it is.
export async function addMissingSummary(plan: Plan, options: SummaryOptions, emit: Emit): Promise<Plan> {
  if (!plan.explanation || plan.explanation.plainSummary) return plan;

  const provider = options.aiProvider !== undefined ? options.aiProvider : mockEnabled() ? mockProvider() : defaultProvider();
  if (!provider) return plan;

  emit({ event: "step", data: { stage: "explain", status: "running" } });
  try {
    // The rules re-read the project for the prompt. This costs no tokens.
    const scan = scanProject(options.projectDir);
    const evidence = collectEvidence(scan, plan.projectName);
    const result = await timeout(
      streamProjectSummary(scan, evidence, plan, provider, (text) => emit({ event: "explanation_delta", data: { text } }), options.signal),
      options.timeoutMs ?? LIMITS.aiTimeoutMs,
      "The explanation",
    );
    emit({ event: "step", data: { stage: "explain", status: "done", detail: "Explanation written" } });
    if (!result.text.trim()) return plan;
    return PlanSchema.parse({ ...plan, explanation: { ...plan.explanation, plainSummary: result.text.slice(0, 600) } });
  } catch (error) {
    console.error("Streamed explanation failed:", error instanceof Error ? error.message : "unknown error");
    emit({ event: "step", data: { stage: "explain", status: "done", detail: "Explanation unavailable" } });
    return plan;
  }
}
