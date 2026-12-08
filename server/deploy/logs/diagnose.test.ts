import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AiProvider } from "../../analyzer/ai/index.js";
import { diagnoseFailure, type DiagnoseInput } from "./diagnose.js";

// The diagnosis is checked the same way as every other AI answer. These tests
// use a fake provider that answers whatever we tell it to, and records what it
// was sent, so we can check nothing secret ever reaches it.

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "diagnose-test-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

// A small uploaded project: a Flask app in api/, plus a secret file.
const projectDir = path.join(temp, "upload");
fs.mkdirSync(path.join(projectDir, "api"), { recursive: true });
fs.writeFileSync(
  path.join(projectDir, "api", "app.py"),
  ["import os", "from flask import Flask", "from flask_cors import CORS", "", "app = Flask(__name__)", "API_KEY = 'sk-abcdefghijklmnopqrstuvwxyz123456'", "", "@app.get('/')", "def home():", "    return 'ok'"].join("\n"),
);
fs.writeFileSync(path.join(projectDir, "api", "requirements.txt"), "flask\ngunicorn\n");
fs.writeFileSync(path.join(projectDir, "api", ".env"), "API_KEY=super-secret-value\n");

const FAILED_LOG = [
  "==> Running 'gunicorn app:app'",
  "Traceback (most recent call last):",
  '  File "/opt/render/project/src/app.py", line 3, in <module>',
  "    from flask_cors import CORS",
  "ModuleNotFoundError: No module named 'flask_cors'",
  "==> Exited with status 1",
];

function fakeAi(answer: unknown | Error) {
  const prompts: string[] = [];
  let calls = 0;
  const provider: AiProvider = {
    name: "fake:test",
    startChat: () => ({
      ask: async (text) => {
        calls += 1;
        prompts.push(text);
        if (answer instanceof Error) throw answer;
        return { toolCall: { name: "submit_diagnosis", input: answer }, inputTokens: 500, outputTokens: 200 };
      },
      answerTool: async () => ({ toolCall: null, inputTokens: 0, outputTokens: 0 }),
    }),
    streamText: async () => ({ text: "", inputTokens: 0, outputTokens: 0 }),
  };
  return { provider, prompts, calls: () => calls };
}

const input = (overrides: Partial<DiagnoseInput> = {}): DiagnoseInput => ({
  service: "backend",
  lines: FAILED_LOG,
  plan: { summary: "A Flask notes API.", projectType: "python-backend" },
  projectDir,
  rootDirectory: "api",
  provider: null,
  ...overrides,
});

const goodAnswer = {
  headline: "Your app needs the flask-cors package",
  whatHappened: "Your code uses flask_cors. It isn't in requirements.txt, so it wasn't installed.",
  file: "api/app.py",
  line: 3,
  fixSteps: ["Open api/requirements.txt.", "Add flask-cors on a new line.", "Upload again."],
  codeFix: { file: "api/requirements.txt", before: "flask\ngunicorn", after: "flask\nflask-cors\ngunicorn" },
  confidence: "high",
};

describe("diagnosing with rules only", () => {
  it("explains a known problem with no AI, pointing at the file in the upload", async () => {
    const diagnosis = await diagnoseFailure(input());
    expect(diagnosis).toMatchObject({ source: "rules", confidence: "high", file: "api/app.py", line: 3 });
    expect(diagnosis.fixSteps.join(" ")).toContain("flask-cors");
    // In the order they appear in the log.
    expect(diagnosis.errorLines).toEqual([
      "Traceback (most recent call last):",
      "ModuleNotFoundError: No module named 'flask_cors'",
      "==> Exited with status 1",
    ]);
  });

  it("gives a friendly message and the last error lines for an unknown problem", async () => {
    const diagnosis = await diagnoseFailure(input({ lines: ["Starting", "panic: the flux capacitor failed"] }));
    expect(diagnosis.source).toBe("rules");
    expect(diagnosis.confidence).toBe("low");
    expect(diagnosis.headline).toBe("The deploy stopped with an error");
    expect(diagnosis.errorLines).toContain("panic: the flux capacitor failed");
  });
});

describe("diagnosing with one AI call", () => {
  it("keeps a code fix that quotes a real file", async () => {
    const ai = fakeAi(goodAnswer);
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));

    expect(ai.calls()).toBe(1);
    expect(diagnosis.source).toBe("rules+ai");
    expect(diagnosis.codeFix?.after).toContain("flask-cors");
    expect(diagnosis.file).toBe("api/app.py");
  });

  it("sends the rules' finding, the log and a snippet of the named file", async () => {
    const ai = fakeAi(goodAnswer);
    await diagnoseFailure(input({ provider: ai.provider }));

    expect(ai.prompts[0]).toContain("Our rules recognised: Python can't find the \"flask_cors\" package");
    expect(ai.prompts[0]).toContain("<deploy_log>");
    expect(ai.prompts[0]).toContain('<code file="api/app.py">');
    expect(ai.prompts[0]).toContain("3: from flask_cors import CORS");
  });

  it("never sends secrets to the AI: not from the code, the log, or a .env file", async () => {
    const ai = fakeAi(goodAnswer);
    await diagnoseFailure(input({ provider: ai.provider, lines: [...FAILED_LOG, "token ghp_abcdefghijklmnopqrstuvwxyz012345", '  File "/opt/render/project/src/.env", line 1'] }));

    expect(ai.prompts[0]).not.toContain("sk-abcdefghijklmnop");
    expect(ai.prompts[0]).not.toContain("ghp_abcdefghij");
    expect(ai.prompts[0]).not.toContain("super-secret-value");
    expect(ai.prompts[0]).not.toContain('<code file="api/.env">');
  });

  it("drops a file the AI invented", async () => {
    const ai = fakeAi({ ...goodAnswer, file: "api/routes/made_up.py", line: 99, codeFix: { file: "api/made_up.py", before: "x", after: "y" } });
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));

    expect(diagnosis.source).toBe("rules+ai");
    expect(diagnosis.codeFix).toBeUndefined();
    // The rules' location is used instead.
    expect(diagnosis.file).toBe("api/app.py");
    expect(diagnosis.line).toBe(3);
  });

  it("drops a code fix whose 'before' isn't really in the file", async () => {
    const ai = fakeAi({ ...goodAnswer, codeFix: { file: "api/app.py", before: "import requests", after: "import httpx" } });
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));
    expect(diagnosis.codeFix).toBeUndefined();
  });

  it("drops a code fix that points at a secret file", async () => {
    const ai = fakeAi({ ...goodAnswer, codeFix: { file: "api/.env", before: "API_KEY=super-secret-value", after: "API_KEY=" } });
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));
    expect(diagnosis.codeFix).toBeUndefined();
  });

  it("drops a code fix longer than 30 lines", async () => {
    const long = Array.from({ length: 31 }, (_, index) => `line ${index}`).join("\n");
    const ai = fakeAi({ ...goodAnswer, codeFix: { file: "api/requirements.txt", before: "flask", after: long } });
    expect((await diagnoseFailure(input({ provider: ai.provider }))).codeFix).toBeUndefined();
  });

  it("falls back to the rules when the AI answers with the wrong shape", async () => {
    const ai = fakeAi({ headline: "Something", fixSteps: "not a list" });
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));
    expect(diagnosis.source).toBe("rules");
    expect(diagnosis.fixSteps.join(" ")).toContain("flask-cors");
  });

  it("falls back to the rules when the AI call fails", async () => {
    const ai = fakeAi(new Error("429 rate limited"));
    const diagnosis = await diagnoseFailure(input({ provider: ai.provider }));
    expect(diagnosis.source).toBe("rules");
  });

  it("asks the AI once per log: the same failure is read from the cache", async () => {
    const cacheDir = fs.mkdtempSync(path.join(temp, "cache-"));
    const ai = fakeAi(goodAnswer);

    const first = await diagnoseFailure(input({ provider: ai.provider, cacheDir }));
    const second = await diagnoseFailure(input({ provider: ai.provider, cacheDir }));

    expect(ai.calls()).toBe(1);
    expect(second).toEqual(first);
  });
});
