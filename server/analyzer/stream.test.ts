import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import { mergeEnrichment } from "./ai/enrich.js";
import { CHECKS } from "./readiness/checks/index.js";
import { mockProvider } from "./ai/mock.js";
import type { AiProvider, AiReply, AiTextResult } from "./ai/index.js";
import { createAnalyzerRouter } from "./routes.js";
import { addMissingSummary, streamAnalysis, type StreamEvent } from "./stream.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "stream-test-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

beforeEach(() => { process.env.ENABLED_PLATFORMS = "vercel,render,neon"; });

// A provider we can make behave any way a real one might.
function fakeProvider(options: {
  deltas?: string[];
  enrichment?: unknown;
  failText?: Error;
  hangText?: boolean;
} = {}): AiProvider {
  return {
    name: "fake:test",
    startChat: () => {
      const answer = (): Promise<AiReply> =>
        Promise.resolve({
          toolCall: { name: "submit_enrichment", input: options.enrichment ?? { findings: [], hostingReasons: [] } },
          inputTokens: 300,
          outputTokens: 120,
        });
      return { ask: answer, answerTool: answer };
    },
    async streamText(_request, onDelta): Promise<AiTextResult> {
      if (options.failText) throw options.failText;
      if (options.hangText) await new Promise(() => {}); // Never settles.
      const deltas = options.deltas ?? ["This is a React app. ", "It builds with Vite."];
      for (const piece of deltas) onDelta(piece);
      return { text: deltas.join(""), inputTokens: 400, outputTokens: 150 };
    },
  };
}

async function collect(name: string, options: Parameters<typeof streamAnalysis>[0] extends never ? never : Partial<Parameters<typeof streamAnalysis>[0]> = {}) {
  const events: StreamEvent[] = [];
  const plan = await streamAnalysis(
    {
      projectDir: path.join(projects, name),
      projectName: name,
      timeoutMs: 50,
      ...options,
    },
    (event) => events.push(event),
  );
  return {
    plan,
    events,
    names: events.map((event) => event.event),
    steps: events.filter((event) => event.event === "step").map((event) => event.data),
    text: events.filter((event) => event.event === "explanation_delta").map((event) => (event.data as { text: string }).text).join(""),
  };
}

describe("the event order", () => {
  it("reports steps, then the explanation, then readiness, then the plan", async () => {
    const { names, steps, text, plan } = await collect("react-custom-output", { aiProvider: fakeProvider() });

    // Steps come first, the plan last, and readiness just before it.
    expect(names[0]).toBe("step");
    expect(names.at(-1)).toBe("plan");
    expect(names.at(-2)).toBe("readiness");
    expect(names.indexOf("explanation_delta")).toBeLessThan(names.indexOf("readiness"));

    expect(steps.map((step) => step.stage)).toEqual([
      "extract", "scan", "scan", "detect", "detect", "readiness", "readiness", "explain", "explain",
    ]);
    expect(steps.find((step) => step.stage === "scan" && step.status === "done")?.detail).toMatch(/Found \d+ files/);
    expect(steps.find((step) => step.stage === "detect" && step.status === "done")?.detail).toContain("React (Vite) frontend");
    // Python checks don't apply to a React app, so they aren't counted as run.
    const relevant = plan!.readiness!.checks!.filter((check) => check.id !== "deploy-target" && check.status !== "not_applicable");
    expect(relevant.length).toBeLessThan(CHECKS.length);
    expect(steps.find((step) => step.stage === "readiness" && step.status === "done")?.detail).toBe(`Ran ${relevant.length} checks: 1 blocker, 0 warnings`);

    expect(text).toBe("This is a React app. It builds with Vite.");
    expect(plan?.explanation?.plainSummary).toBe("This is a React app. It builds with Vite.");
    expect(PlanSchema.safeParse(plan).success).toBe(true);
  });

  it("sends readiness with a verdict, a score and the findings", async () => {
    const { events } = await collect("react-custom-output", { aiProvider: fakeProvider() });
    const readiness = events.find((event) => event.event === "readiness")?.data as Plan["readiness"];

    expect(readiness).toMatchObject({ verdict: "not_ready", score: 75 });
    expect(readiness?.findings[0].checkId).toBe("hardcoded-localhost");
  });

  it("stays inside the two-call budget per upload", async () => {
    const clear = await collect("react-custom-output", { aiProvider: fakeProvider() });
    expect(clear.plan?.analysis.claudeCalls).toBe(2);

    // An unclear project spends a call on the plan itself, so enrichment is skipped.
    const unclear = await collect("same-folder-app", { aiProvider: fakeProvider(), provider: fakeProvider() });
    expect(unclear.plan?.analysis.claudeCalls).toBeLessThanOrEqual(2);
  });
});

describe("falling back when the AI can't help", () => {
  it("says so and still sends readiness and the plan with no key", async () => {
    const { names, steps, plan } = await collect("react-custom-output", { aiProvider: null });

    expect(steps.some((step) => step.detail === "AI unavailable, showing rule-based results")).toBe(true);
    expect(names).toContain("readiness");
    expect(names.at(-1)).toBe("plan");
    expect(plan?.analysis.source).toBe("rules");
    expect(plan?.readiness?.findings.length).toBeGreaterThan(0);
  });

  it("recovers when the explanation call throws", async () => {
    const { steps, names, plan } = await collect("react-custom-output", {
      aiProvider: fakeProvider({ failText: new Error("429 rate limit") }),
    });

    expect(steps.some((step) => step.detail === "Explanation unavailable")).toBe(true);
    expect(steps.some((step) => step.detail === "AI unavailable, showing rule-based results")).toBe(true);
    expect(names.at(-1)).toBe("plan");
    expect(plan?.readiness?.verdict).toBe("not_ready");
  });

  it("recovers when the explanation call hangs past the timeout", async () => {
    const { steps, names } = await collect("react-custom-output", {
      aiProvider: fakeProvider({ hangText: true }),
    });

    expect(steps.some((step) => step.detail === "Explanation unavailable")).toBe(true);
    expect(names.at(-1)).toBe("plan");
  });

  it("recovers when the extra explanations come back as invalid JSON", async () => {
    const { steps, plan } = await collect("react-custom-output", {
      aiProvider: fakeProvider({ enrichment: { findings: "not a list" } }),
    });

    expect(steps.some((step) => step.detail === "AI unavailable, showing rule-based results")).toBe(true);
    // The rules' own explanation survives.
    expect(plan?.readiness?.findings[0].plainExplanation).toContain("localhost means");
  });

  it("sends one friendly error when the project folder is missing", async () => {
    const { names, events } = await collect("does-not-exist", { aiProvider: fakeProvider() });
    expect(names).toContain("error");
    const message = (events.find((event) => event.event === "error")?.data as { message: string }).message;
    expect(message).toBe("We couldn't finish analyzing this project. Try uploading it again.");
    expect(message).not.toContain("ENOENT");
  });
});

describe("the AI may never weaken a finding", () => {
  const plan = (): Plan =>
    PlanSchema.parse({
      projectName: "x", projectType: "react-vite", summary: "s",
      platform: "vercel", rootDirectory: ".", installCommand: null, buildCommand: null,
      outputDirectory: null, startCommand: null,
      services: [{ role: "frontend", platform: "vercel", rootDirectory: ".", installCommand: null, buildCommand: null, outputDirectory: null, startCommand: null }],
      databaseType: null, requiredEnvVars: [],
      recommendation: { reasons: [], alternatives: [] },
      confidence: "high", evidence: [], warnings: [], supported: true, needsReview: false,
      readiness: {
        verdict: "not_ready", score: 75,
        findings: [{ checkId: "hardcoded-localhost", severity: "blocker", title: "Calls localhost", file: "src/api.js", line: 1, fix: "Use an env var", autoFixable: false }],
      },
      analysis: { source: "rules", claudeCalls: 0, inputTokens: 0, outputTokens: 0, cached: false },
    });

  it("only writes the plain explanation, never the severity", () => {
    const merged = mergeEnrichment(plan(), {
      findings: [{
        checkId: "hardcoded-localhost", file: "src/api.js", line: 1,
        plainExplanation: "The browser would ask its own machine for the data.",
        // A reply trying to downgrade the finding carries no weight: these keys
        // aren't in the schema, so they never reach the merge.
        ...({ severity: "info", title: "Nothing to worry about", fix: "Ignore this" } as object),
      }],
      hostingReasons: [{ role: "frontend", platform: "vercel", reason: "It serves built files." }],
    });

    const finding = merged.readiness!.findings[0];
    expect(finding.severity).toBe("blocker");
    expect(finding.title).toBe("Calls localhost");
    expect(finding.fix).toBe("Use an env var");
    expect(finding.plainExplanation).toBe("The browser would ask its own machine for the data.");
    expect(merged.readiness!.verdict).toBe("not_ready");
    expect(merged.readiness!.findings).toHaveLength(1);
  });

  it("drops a hosting reason for a service that isn't in the plan", () => {
    const merged = mergeEnrichment(plan(), {
      findings: [],
      hostingReasons: [{ role: "database", platform: "neon", reason: "Invented." }],
    });
    expect(merged.explanation?.hostingReasons ?? []).toEqual([]);
  });
});

describe("MOCK_AI", () => {
  it("streams text and fills in the plain explanations offline", async () => {
    const { text, plan, names } = await collect("react-custom-output", { aiProvider: mockProvider() });

    expect(text).toContain("React");
    expect(names.at(-1)).toBe("plan");
    expect(plan?.readiness?.findings[0].plainExplanation).toContain("In plain words");
    expect(plan?.explanation?.hostingReasons?.[0]).toMatchObject({ role: "frontend", platform: "vercel" });
  });
});

describe("a saved plan with no plain explanation", () => {
  async function planWithoutSummary(name: string): Promise<Plan> {
    const { plan } = await collect(name, { aiProvider: null });
    expect(plan?.explanation?.plainSummary).toBeUndefined();
    return plan!;
  }

  it("gets the explanation written with one AI call, and keeps the rest", async () => {
    const saved = await planWithoutSummary("backend-flask");
    const events: StreamEvent[] = [];
    let calls = 0;
    const provider = fakeProvider({ deltas: ["A small Flask API. ", "It runs on Render."] });
    const counting: AiProvider = { ...provider, streamText: (request, onDelta) => { calls += 1; return provider.streamText(request, onDelta); } };

    const filled = await addMissingSummary(saved, { projectDir: path.join(projects, "backend-flask"), aiProvider: counting }, (event) => events.push(event));

    expect(calls).toBe(1);
    expect(filled.explanation?.plainSummary).toBe("A small Flask API. It runs on Render.");
    expect(events.filter((event) => event.event === "explanation_delta")).toHaveLength(2);
    expect({ ...filled, explanation: { ...filled.explanation, plainSummary: undefined } }).toEqual({
      ...saved,
      explanation: { ...saved.explanation, plainSummary: undefined },
    });
  });

  it("doesn't call the AI when the explanation is already there", async () => {
    const saved = { ...(await planWithoutSummary("backend-flask")) };
    saved.explanation = { ...saved.explanation!, plainSummary: "Already written." };
    const failing = fakeProvider({ failText: new Error("should not be called") });

    const filled = await addMissingSummary(saved, { projectDir: path.join(projects, "backend-flask"), aiProvider: failing }, () => {});
    expect(filled).toBe(saved);
  });

  it("returns the saved plan unchanged when the AI fails again", async () => {
    const saved = await planWithoutSummary("backend-flask");
    const events: StreamEvent[] = [];

    const filled = await addMissingSummary(
      saved,
      { projectDir: path.join(projects, "backend-flask"), aiProvider: fakeProvider({ failText: new Error("rate limited") }) },
      (event) => events.push(event),
    );

    expect(filled).toBe(saved);
    expect(events.at(-1)).toMatchObject({ event: "step", data: { stage: "explain", detail: "Explanation unavailable" } });
  });
});

describe("the SSE route", () => {
  // The project folder is written straight into the data directory, so this
  // test checks the route and its wire format, not the upload.
  function startServer(fixture: string) {
    const dataDir = fs.mkdtempSync(path.join(temp, "data-"));
    const id = crypto.randomUUID();
    const projectDir = path.join(dataDir, "projects", id);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.cpSync(path.join(projects, fixture), path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "meta.json"),
      JSON.stringify({ hash: crypto.randomUUID(), name: fixture, withheldSecretFiles: [], fileCount: 4 }),
    );

    const app = express();
    app.use("/api", createAnalyzerRouter(dataDir));
    const server = http.createServer(app);
    return new Promise<{ id: string; port: number; close: () => Promise<void> }>((resolve) => {
      server.listen(0, () => {
        const port = (server.address() as { port: number }).port;
        resolve({ id, port, close: () => new Promise<void>((done) => server.close(() => done())) });
      });
    });
  }

  it("writes real Server-Sent Events and ends with the plan", async () => {
    const server = await startServer("react-basic");
    try {
      const response = await fetch(`http://localhost:${server.port}/api/projects/${server.id}/analyze/stream`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");

      const body = await response.text();
      const events = [...body.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((match) => ({
        event: match[1],
        data: JSON.parse(match[2]),
      }));

      expect(events[0]).toMatchObject({ event: "step", data: { stage: "extract", detail: "Unpacked 4 files" } });
      expect(events.map((event) => event.event)).toContain("readiness");
      expect(events.at(-1)?.event).toBe("plan");
      expect(PlanSchema.safeParse(events.at(-1)?.data.plan).success).toBe(true);
      // No key is set in tests, so the rules did all of it.
      expect(events.at(-1)?.data.plan.analysis.source).toBe("rules");
    } finally {
      await server.close();
    }
  });

  it("writes the explanation for a saved analysis that lacks one, then reuses it", async () => {
    const server = await startServer("backend-flask");
    const read = async () => {
      const body = await (await fetch(`http://localhost:${server.port}/api/projects/${server.id}/analyze/stream`)).text();
      const events = [...body.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((match) => ({ event: match[1], data: JSON.parse(match[2]) }));
      return {
        events,
        text: events.filter((event) => event.event === "explanation_delta").map((event) => event.data.text).join(""),
        plan: events.at(-1)?.data.plan as Plan,
      };
    };

    try {
      // 1. The first upload has no AI, so the saved plan has no explanation.
      const first = await read();
      expect(first.text).toBe("");
      expect(first.plan.explanation?.plainSummary).toBeUndefined();

      // 2. The saved analysis is used, and the missing explanation is written now.
      process.env.MOCK_AI = "true";
      const second = await read();
      expect(second.events[0]).toMatchObject({ data: { detail: "Using the saved analysis for this zip" } });
      expect(second.text.length).toBeGreaterThan(0);
      expect(second.plan.analysis.cached).toBe(true);
      expect(second.plan.explanation?.plainSummary).toBeTruthy();

      // 3. With no AI at all, the saved explanation is still shown.
      delete process.env.MOCK_AI;
      const third = await read();
      expect(third.text.trim()).toBe(second.plan.explanation?.plainSummary?.trim());
      expect(third.plan.explanation?.plainSummary).toBe(second.plan.explanation?.plainSummary);
    } finally {
      delete process.env.MOCK_AI;
      await server.close();
    }
  });

  it("returns 404 for an unknown project", async () => {
    const server = await startServer("react-basic");
    try {
      const response = await fetch(`http://localhost:${server.port}/api/projects/${crypto.randomUUID()}/analyze/stream`);
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe("Project not found.");
    } finally {
      await server.close();
    }
  });
});
