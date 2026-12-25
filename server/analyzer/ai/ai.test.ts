import { enrichPlan } from "./enrich.js";
import { fetchWhenFree } from "./gemini.js";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AiSubmissionSchema } from "../../../shared/plan.js";
import { analyzeProject } from "../analyze.js";
import { defaultStreamGenerateContent } from "./gemini.js";
import { defaultProvider, geminiProvider, toGeminiSchema, type GenerateContent } from "./index.js";

const projects = path.resolve(import.meta.dirname, "../../../test-projects");
const unclear = path.join(projects, "same-folder-app");

const submission = {
  summary: "React frontend served by an Express server from one folder.",
  projectType: "fullstack",
  services: [{ role: "backend", platform: "render", rootDirectory: ".", installCommand: "npm install", buildCommand: "npm run build", outputDirectory: null, startCommand: "npm start" }],
  reasons: ["Express serves the built frontend in server.js, so both deploy together."],
  warnings: [],
  confidence: "high",
};

const functionCall = (name: string, args: unknown) => ({
  candidates: [{ content: { parts: [{ functionCall: { name, args } }] } }],
  usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 120, thoughtsTokenCount: 30 },
});

// Typed arguments, so mock.calls can be read in the assertions below.
const geminiStub = (reply: (model: string, body: any) => unknown) => vi.fn(async (model: string, body: any) => reply(model, body) as any);

const analyzeWithGemini = (generate: GenerateContent, model = "gemini-2.5-flash") =>
  analyzeProject({ projectDir: unclear, projectName: "same-folder-app", provider: geminiProvider(generate, model) });

describe("the Gemini request schema", () => {
  const clean = toGeminiSchema(z.toJSONSchema(AiSubmissionSchema)) as any;

  it("drops the keywords Gemini rejects", () => {
    const text = JSON.stringify(clean);
    expect(text).not.toContain("additionalProperties");
    expect(text).not.toContain("$schema");
    expect(text).not.toContain('"null"');
  });

  it("keeps nullable fields and enums usable", () => {
    const service = clean.properties.services.items.properties;
    expect(service.installCommand).toEqual({ type: "string", nullable: true });
    expect(service.role).toEqual({ type: "string", enum: ["frontend", "backend", "database"] });
    expect(clean.required).toContain("services");
  });
});

describe("the Gemini provider", () => {
  it("forces a function call and reads the answer", async () => {
    const generate = geminiStub(() => functionCall("submit_analysis", submission));
    const plan = await analyzeWithGemini(generate as any);

    const [model, body] = generate.mock.calls[0];
    expect(generate).toHaveBeenCalledTimes(1);
    expect(model).toBe("gemini-2.5-flash");
    expect(body.toolConfig.functionCallingConfig.mode).toBe("ANY");
    expect(body.generationConfig.maxOutputTokens).toBe(800);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(body.systemInstruction.parts[0].text).toContain("untrusted");
    expect(plan).toMatchObject({
      platform: "render",
      analysis: { source: "rules+ai", claudeCalls: 1, inputTokens: 500, outputTokens: 150, model: "gemini:gemini-2.5-flash" },
    });
  });

  it("leaves thinking alone on a Pro model, which can't turn it off", async () => {
    const generate = geminiStub(() => functionCall("submit_analysis", submission));
    await analyzeWithGemini(generate as any, "gemini-2.5-pro");
    expect(generate.mock.calls[0][1].generationConfig.thinkingConfig).toBeUndefined();
  });

  it("answers a file request and then forces the final answer", async () => {
    const replies = [
      functionCall("request_files", { paths: ["server.js", "../../etc/passwd", ".env"] }),
      functionCall("submit_analysis", submission),
    ];
    const generate = geminiStub(() => replies.shift());
    const plan = await analyzeWithGemini(generate as any);

    expect(generate).toHaveBeenCalledTimes(2);
    const second = generate.mock.calls[1][1];
    expect(second.toolConfig.functionCallingConfig.allowedFunctionNames).toEqual(["submit_analysis"]);
    expect(second.contents.map((turn: any) => turn.role)).toEqual(["user", "model", "user"]);

    // The refused paths are read back to the model as part of its own request,
    // but nothing outside the project is ever sent as content.
    const answer: string = second.contents[2].parts[0].functionResponse.response.result;
    expect(answer).toContain("<project_data>");
    expect(answer).not.toContain("etc/passwd");
    expect(answer).not.toContain(".env");
    expect(plan.analysis.claudeCalls).toBe(2);
  });

  it("falls back to the rules when Gemini blocks the request", async () => {
    const generate = geminiStub(() => ({ promptFeedback: { blockReason: "SAFETY" } }));
    const plan = await analyzeWithGemini(generate as any);
    expect(plan.warnings.join()).toContain("AI analysis failed");
    expect(plan.needsReview).toBe(true);
    expect(plan.explanation?.source).toBe("rules");
  });

  it("needs review when Gemini returns no function call", async () => {
    const generate = geminiStub(() => ({ candidates: [{ content: { parts: [{ text: "I think it is a website." }] } }] }));
    const plan = await analyzeWithGemini(generate as any);
    expect(plan.needsReview).toBe(true);
    expect(plan.warnings.join()).toContain("safety checks");
  });
});

describe("choosing the AI provider", () => {
  const keys = ["LLM_PROVIDER", "GEMINI_API_KEY", "GEMINI_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANALYZER_MODEL"];
  const withEnv = (values: Record<string, string>) => {
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, values);
    try {
      return defaultProvider()?.name ?? null;
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  };

  it("uses Gemini by default", () => {
    expect(withEnv({ GEMINI_API_KEY: "test-key" })).toBe("gemini:gemini-3.5-flash-lite");
    expect(withEnv({ GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-3.5-flash" })).toBe("gemini:gemini-3.5-flash");
  });

  it("uses Anthropic only when asked", () => {
    expect(withEnv({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key" })).toBe("anthropic:claude-haiku-5-5");
  });

  it("returns nothing without a key or with an unknown provider", () => {
    expect(withEnv({})).toBe(null);
    expect(withEnv({ LLM_PROVIDER: "anthropic" })).toBe(null);
    expect(withEnv({ LLM_PROVIDER: "openai", GEMINI_API_KEY: "test-key" })).toBe(null);
  });
});

describe("newer Gemini models", () => {
  it("sends a thinking level, not a budget, to a Gemini 3 model", async () => {
    let sent: any;
    const provider = geminiProvider(async (_model, body) => {
      sent = body;
      return { candidates: [{ content: { parts: [{ functionCall: { name: "answer", args: {} } }] } }] };
    }, "gemini-3.5-flash-lite");

    await provider.startChat("system", [{ name: "answer", description: "Answer", schema: z.object({}) }]).ask("hi", { maxOutputTokens: 100, forceTool: "answer", thinkingBudget: 0 });

    expect(sent.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
  });

  it("reads a stream whose lines end in \\r\\n", async () => {
    const chunk = (text: string) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\r\n\r\n`;
    const pieces = [chunk("Hello "), chunk("there")];
    const body = (async function* () {
      for (const piece of pieces) yield new TextEncoder().encode(piece);
    })();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, body } as unknown as Response);
    const savedKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";

    const chunks: string[] = [];
    await defaultStreamGenerateContent()!("gemini-3.5-flash-lite", {}, (data: { candidates?: { content?: { parts?: { text?: string }[] } }[] }) => {
      for (const part of data.candidates?.[0]?.content?.parts ?? []) if (part.text) chunks.push(part.text);
    });

    expect(chunks.join("")).toBe("Hello there");
    fetchSpy.mockRestore();
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
  });
});

describe("when the free AI misbehaves", () => {
  it("keeps the explanations when a finding has a blank line or file", async () => {
    const finding = { checkId: "spa-refresh-404", severity: "warning", title: "t", fix: "f" };
    const plan = { services: [], readiness: { findings: [finding] } } as never;
    const answer = { findings: [{ checkId: "spa-refresh-404", file: "", line: 0, plainExplanation: "Refreshing shows a 404." }], hostingReasons: [] };
    const provider = { startChat: () => ({ ask: async () => ({ toolCall: { name: "submit_enrichment", input: answer }, inputTokens: 1, outputTokens: 1 }) }) } as never;
    const result = await enrichPlan(plan, provider);
    expect(result.problems).toEqual([]);
    expect(result.plan.readiness?.findings[0]).toEqual({ ...finding, plainExplanation: "Refreshing shows a 404." });
  });

  it("asks once more when Google is busy, but never after another error", async () => {
    const statuses = [503, 200, 503, 503, 429];
    const fetchMock = vi.fn(async () => new Response("{}", { status: statuses.shift() }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect((await fetchWhenFree("https://x", {}, 0)).status).toBe(200);
      expect((await fetchWhenFree("https://x", {}, 0)).status).toBe(503);
      expect((await fetchWhenFree("https://x", {}, 0)).status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
