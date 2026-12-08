import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PlanSchema, type Plan } from "../../shared/plan.js";
import type { AiProvider, AiReply, AskOptions } from "./ai/index.js";
import { analyzeProject } from "./analyze.js";

const projects = path.resolve(import.meta.dirname, "../../test-projects");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "explain-test-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

beforeEach(() => { process.env.ENABLED_PLATFORMS = "vercel,render,neon"; });

// Records what we send and replies with canned tool calls.
function stubProvider(toolCalls: ({ name: string; input: unknown } | null)[]) {
  const asked: { text: string; options: AskOptions }[] = [];
  let index = 0;
  const reply = (text: string, options: AskOptions): Promise<AiReply> => {
    asked.push({ text, options });
    const toolCall = toolCalls[index] ?? null;
    index += 1;
    return Promise.resolve({ toolCall, inputTokens: 700, outputTokens: 400 });
  };
  const provider: AiProvider = {
    name: "stub:test",
    startChat: () => ({ ask: reply, answerTool: reply }),
    // This stub is only used for the tool-calling path.
    streamText: async () => ({ text: "", inputTokens: 0, outputTokens: 0 }),
  };
  return { provider, asked };
}

const aiExplanation = {
  files: [
    { path: "server/index.js", purpose: "Express app that serves the API." },
    { path: "nope/invented.js", purpose: "A file the AI made up." },
  ],
  folders: [
    { path: "server", purpose: "The API and its routes." },
    { path: "ghost", purpose: "A folder that isn't there." },
  ],
  reasoning: [
    { title: "Read the two package files", detail: "client/package.json builds with Vite and server/package.json depends on express.", files: ["client/package.json", "server/package.json"] },
    { title: "Checked the server entry", detail: "server/index.js reads process.env.PORT, so the host must keep the process alive.", files: ["server/index.js", "made-up.js"] },
  ],
  rejected: [{ option: "One Render service for both parts", why: "The frontend builds to static files, which Vercel serves faster." }],
  risks: ["The frontend must point at the Render URL, not localhost."],
};

const explainFullstack = (provider: AiProvider) =>
  analyzeProject({ projectDir: path.join(projects, "fullstack-express"), projectName: "fullstack-express", provider, explain: "ai" });

describe("the rules explain every upload for free", () => {
  let plan: Plan;
  beforeEach(async () => {
    plan = await analyzeProject({ projectDir: path.join(projects, "fullstack-express"), projectName: "fullstack-express", createMessage: null });
  });

  it("explains the project without using the AI", () => {
    expect(PlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.explanation?.source).toBe("rules");
    expect(plan.analysis).toMatchObject({ source: "rules", claudeCalls: 0, inputTokens: 0, outputTokens: 0 });
  });

  it("groups the detected stack", () => {
    const stack = Object.fromEntries((plan.explanation?.stack ?? []).map((group) => [group.category, group.items]));
    expect(stack.Frontend).toEqual(["React (Vite)"]);
    expect(stack.Backend).toEqual(["Express"]);
    expect(stack.Database).toEqual(["Postgres"]);
  });

  it("explains real files and folders only", () => {
    const files = plan.explanation?.files ?? [];
    const folders = plan.explanation?.folders ?? [];
    expect(files.find((file) => file.path === "server/package.json")?.purpose).toContain("dependencies");
    expect(folders.map((folder) => folder.path)).toEqual(expect.arrayContaining(["client", "server"]));
    expect(files.every((file) => file.purpose.length > 0)).toBe(true);
  });

  it("numbers the reasoning and cites files that exist", async () => {
    const steps = plan.explanation?.reasoning ?? [];
    const real = new Set(fs.readdirSync(path.join(projects, "fullstack-express"), { recursive: true }).map((file) => String(file).replaceAll("\\", "/")));
    expect(steps.length).toBeGreaterThanOrEqual(5);
    expect(steps.map((step) => step.title).join(" | ")).toContain("Chose Vercel for the frontend");
    for (const step of steps) {
      for (const file of step.files) expect(real.has(file)).toBe(true);
    }
  });

  it("puts the deployment steps in a workable order", () => {
    const titles = (plan.explanation?.deploymentSteps ?? []).map((step) => step.title);
    expect(titles[0]).toContain("Neon");
    expect(titles[1]).toContain("backend on Render");
    expect(titles[2]).toContain("frontend on Vercel");
    expect(titles[3]).toContain("check it really works");
  });

  it("says what it ruled out", () => {
    const rejected = (plan.explanation?.rejected ?? []).map((option) => option.option);
    expect(rejected).toContain("Vercel for the backend");
  });
});

describe("the AI explanation is checked before it is shown", () => {
  it("keeps the rules' facts and adds the AI's reasoning", async () => {
    const stub = stubProvider([{ name: "submit_explanation", input: aiExplanation }]);
    const plan = await explainFullstack(stub.provider);
    const explanation = plan.explanation!;

    expect(explanation.source).toBe("rules+ai");
    expect(explanation.reasoning[0].title).toBe("Read the two package files");
    expect(explanation.reasoning.at(-1)?.title).toBe("Checked what breaks after deploying");
    expect(explanation.risks).toEqual(["The frontend must point at the Render URL, not localhost."]);
    // The rules still own the stack and the deployment order.
    expect(explanation.deploymentSteps[0].title).toContain("Neon");
    expect(explanation.stack.some((group) => group.category === "Database")).toBe(true);
    expect(plan.analysis).toMatchObject({ source: "rules+ai", claudeCalls: 1, inputTokens: 700, outputTokens: 400, model: "stub:test" });
  });

  it("drops every path the AI invented", async () => {
    const stub = stubProvider([{ name: "submit_explanation", input: aiExplanation }]);
    const explanation = (await explainFullstack(stub.provider)).explanation!;

    expect(explanation.files.map((file) => file.path)).toContain("server/index.js");
    expect(explanation.files.map((file) => file.path)).not.toContain("nope/invented.js");
    expect(explanation.folders.map((folder) => folder.path)).not.toContain("ghost");
    expect(explanation.reasoning[1].files).toEqual(["server/index.js"]);
  });

  it("asks once, with the explanation token limit", async () => {
    const stub = stubProvider([{ name: "submit_explanation", input: aiExplanation }]);
    await explainFullstack(stub.provider);
    expect(stub.asked).toHaveLength(1);
    expect(stub.asked[0].options).toMatchObject({ maxOutputTokens: 3_000, thinkingBudget: 1_000, forceTool: "submit_explanation" });
  });

  it("costs nothing extra when the rules are already sure", async () => {
    const stub = stubProvider([{ name: "submit_explanation", input: aiExplanation }]);
    const plan = await analyzeProject({ projectDir: path.join(projects, "react-basic"), projectName: "react-basic", provider: stub.provider, explain: "ai" });
    expect(plan.analysis.claudeCalls).toBe(1); // The explanation only, no second opinion on the plan.
  });

  it("shows the rules explanation when the AI answer is unusable", async () => {
    for (const toolCall of [null, { name: "submit_explanation", input: { files: "not a list" } }]) {
      const stub = stubProvider([toolCall]);
      const plan = await explainFullstack(stub.provider);
      expect(plan.explanation?.source).toBe("rules");
      expect(plan.explanation?.reasoning.length).toBeGreaterThan(0);
      expect(PlanSchema.safeParse(plan).success).toBe(true);
    }
  });

  it("never sends secrets in the explanation request", async () => {
    const dir = path.join(temp, "with-secrets");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>Hi</h1>");
    fs.writeFileSync(path.join(dir, ".env"), "API_KEY=super-secret-value");
    fs.writeFileSync(path.join(dir, "app.js"), 'const token = "hardcoded-secret-value";');

    const stub = stubProvider([{ name: "submit_explanation", input: { ...aiExplanation, files: [], folders: [], reasoning: [{ title: "Read the page", detail: "index.html has no build step.", files: ["index.html"] }] } }]);
    await analyzeProject({ projectDir: dir, projectName: "with-secrets", provider: stub.provider, explain: "ai" });

    const sent = stub.asked[0].text;
    expect(sent).not.toContain("super-secret-value");
    expect(sent).not.toContain("hardcoded-secret-value");
    expect(sent).not.toContain(".env\"");
  });
});
