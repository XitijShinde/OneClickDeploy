import { describe, expect, it } from "vitest";
import { KNOWN_ERROR_IDS, matchKnownError, projectPath, pythonLocation } from "./known-errors.js";

// One real-looking log per known problem. Each must be recognised as the
// right problem, with a fix a beginner can act on, and the file and line
// where the log shows them.

type Case = {
  id: string;
  log: string[];
  fixMentions: string;
  file?: string;
  line?: number;
};

const CASES: Case[] = [
  // AI and machine learning failures.
  {
    id: "chroma-sqlite",
    log: [
      '  File "/opt/render/project/src/app.py", line 3, in <module>',
      "    import chromadb",
      "RuntimeError: Your system has an unsupported version of sqlite3. Chroma requires sqlite3 >= 3.35.0.",
      "==> Exited with status 1",
    ],
    fixMentions: "pysqlite3-binary",
  },
  {
    id: "libgl-missing",
    log: [
      '  File "/opt/render/project/src/detect.py", line 2, in <module>',
      "    import cv2",
      "ImportError: libGL.so.1: cannot open shared object file: No such file or directory",
    ],
    fixMentions: "opencv-python-headless",
    file: "detect.py",
    line: 2,
  },
  {
    id: "disk-full",
    log: ["Collecting torch==2.3.0", "ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device", "==> Build failed"],
    fixMentions: "whl/cpu",
  },
  {
    id: "gradio-local",
    log: ["* Running on local URL:  http://127.0.0.1:7860", "==> No open ports detected, continuing to scan..."],
    fixMentions: "0.0.0.0",
  },
  {
    id: "model-file-missing",
    log: [
      '  File "/opt/render/project/src/main.py", line 7, in <module>',
      '    model = joblib.load("models/model.pkl")',
      "FileNotFoundError: [Errno 2] No such file or directory: 'models/model.pkl'",
    ],
    fixMentions: "Hugging Face",
    file: "main.py",
    line: 7,
  },
  {
    id: "llm-auth",
    log: [
      '  File "/opt/render/project/src/app.py", line 21, in chat',
      "openai.AuthenticationError: Error code: 401 - {'error': {'message': 'Incorrect API key provided', 'code': 'invalid_api_key'}}",
    ],
    fixMentions: "OPENAI_API_KEY",
    file: "app.py",
    line: 21,
  },
  {
    id: "llm-quota",
    log: ["openai.RateLimitError: Error code: 429 - {'error': {'code': 'insufficient_quota'}}"],
    fixMentions: "Groq or Gemini",
  },
  {
    id: "python-module-missing",
    log: [
      "Traceback (most recent call last):",
      '  File "/opt/render/project/src/.venv/lib/python3.11/site-packages/gunicorn/arbiter.py", line 609, in spawn_worker',
      '  File "/opt/render/project/src/app.py", line 4, in <module>',
      "    from flask_cors import CORS",
      "ModuleNotFoundError: No module named 'flask_cors'",
    ],
    fixMentions: "flask-cors",
    file: "app.py",
    line: 4,
  },
  {
    id: "server-command-missing",
    log: ["==> Running 'gunicorn app:app'", "bash: line 1: gunicorn: command not found", "==> Exited with status 127"],
    fixMentions: "gunicorn",
    file: "requirements.txt",
  },
  {
    id: "app-object-missing",
    log: ["[ERROR] Failed to find attribute 'app' in 'main'.", "[INFO] Worker exiting (pid: 52)"],
    fixMentions: "Flask(__name__)",
    file: "main.py",
  },
  {
    id: "wrong-import-path",
    log: ["vite v5.4.2 building for production...", 'error during build:', 'Could not resolve "./components/header" from "src/App.jsx"'],
    fixMentions: "capital letters",
    file: "src/App.jsx",
  },
  {
    id: "node-module-missing",
    log: ["node:internal/modules/cjs/loader:1148", "Error: Cannot find module 'express'", "Require stack:", "- /opt/render/project/src/server.js"],
    fixMentions: "npm install express",
    file: "package.json",
  },
  {
    id: "npm-missing-script",
    log: ["==> Running build command 'npm install && npm run build'...", 'npm ERR! Missing script: "build"', "npm ERR! To see a list of scripts, run:"],
    fixMentions: '"build"',
    file: "package.json",
  },
  {
    id: "no-open-port",
    log: ["==> Running 'node server.js'", "Server running on http://localhost:3000", "==> No open ports detected, continuing to scan..."],
    fixMentions: "0.0.0.0",
  },
  {
    id: "out-of-memory",
    log: ["<--- Last few GCs --->", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"],
    fixMentions: "smaller",
  },
  {
    id: "python-syntax",
    log: ['  File "/opt/render/project/src/app.py", line 12', "    def home(", "            ^", "SyntaxError: '(' was never closed"],
    fixMentions: "bracket",
    file: "app.py",
    line: 12,
  },
  {
    id: "typescript-error",
    log: ["> tsc -b && vite build", "src/App.tsx(14,7): error TS2322: Type 'string' is not assignable to type 'number'."],
    fixMentions: "npm run build",
    file: "src/App.tsx",
    line: 14,
  },
  {
    id: "js-syntax",
    log: ["/opt/render/project/src/server.js:22", "  app.get('/', (req, res) => {", "SyntaxError: Unexpected token ')'", "    at internalCompileFunction (node:internal/vm:76:18)", "    at Object.<anonymous> (/opt/render/project/src/server.js:22:3)"],
    fixMentions: "bracket",
    file: "server.js",
    line: 22,
  },
  {
    id: "file-not-found",
    log: ['  File "/opt/render/project/src/app.py", line 9, in <module>', "    df = pd.read_csv('C:\\Users\\student\\Desktop\\data.csv')", "FileNotFoundError: [Errno 2] No such file or directory: 'C:\\Users\\student\\Desktop\\data.csv'"],
    fixMentions: "os.path.join",
    file: "app.py",
    line: 9,
  },
  {
    id: "runtime-version",
    log: ["Collecting numpy==1.21.0", "ERROR: Could not find a version that satisfies the requirement numpy==1.21.0", "ERROR: No matching distribution found for numpy==1.21.0"],
    fixMentions: "requirements.txt",
    file: "requirements.txt",
  },
  {
    id: "env-var-missing",
    log: ['  File "/opt/render/project/src/config.py", line 3, in <module>', '    SECRET_KEY = os.environ["SECRET_KEY"]', "KeyError: 'SECRET_KEY'"],
    fixMentions: "SECRET_KEY",
    file: "config.py",
    line: 3,
  },
  {
    id: "database-unreachable",
    log: ['psycopg2.OperationalError: connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused'],
    fixMentions: "DATABASE_URL",
  },
  {
    id: "cors-blocked",
    log: ["Access to fetch at 'https://notes-api.onrender.com/api' from origin 'https://notes.vercel.app' has been blocked by CORS policy"],
    fixMentions: "FRONTEND_URL",
  },
  {
    id: "build-timeout",
    log: ["Collecting torch", "==> Build exceeded the time limit of 15 minutes"],
    fixMentions: "torch",
  },
  {
    id: "spa-refresh-404",
    log: ["GET /dashboard 404", "404: NOT_FOUND", "Code: NOT_FOUND"],
    fixMentions: "vercel.json",
  },
  {
    id: "exited-with-error",
    log: ["something unusual happened", "==> Exited with status 1"],
    fixMentions: "technical logs",
  },
];

describe("the known-error library", () => {
  it("has at least 15 problems, each with a test here", () => {
    expect(KNOWN_ERROR_IDS.length).toBeGreaterThanOrEqual(15);
    expect(new Set(CASES.map((test) => test.id))).toEqual(new Set(KNOWN_ERROR_IDS));
  });

  it.each(CASES)("recognises $id", ({ id, log, fixMentions, file, line }) => {
    const found = matchKnownError(log);

    expect(found?.id).toBe(id);
    expect(found?.title.length).toBeGreaterThan(0);
    expect(found?.simpleExplanation.length).toBeGreaterThan(0);
    expect(found?.fixSteps.length).toBeGreaterThan(0);
    expect(found?.fixSteps.length).toBeLessThanOrEqual(4);
    expect([found?.simpleExplanation, ...(found?.fixSteps ?? [])].join(" ")).toContain(fixMentions);
    if (file) expect(found?.file).toBe(file);
    if (line) expect(found?.line).toBe(line);
  });

  it("prefers the real cause over the generic exit line", () => {
    const found = matchKnownError(["ModuleNotFoundError: No module named 'requests'", "==> Exited with status 1"]);
    expect(found?.id).toBe("python-module-missing");
  });

  it("tells a missing local file apart from a Windows path", () => {
    const local = matchKnownError(["FileNotFoundError: [Errno 2] No such file or directory: 'data/notes.json'"]);
    expect(local?.simpleExplanation).toContain("capital letters");
    expect(local?.simpleExplanation).not.toContain("Windows");
  });

  it("says a missing relative file is a file name problem, not a package", () => {
    expect(matchKnownError(["Error: Cannot find module './Routes/notes'"])?.title).toContain("./Routes/notes");
  });

  it("returns null when nothing is recognised", () => {
    expect(matchKnownError(["all good", "==> Your service is live 🎉"])).toBeNull();
  });

  it("turns platform paths into project paths", () => {
    expect(projectPath("/opt/render/project/src/api/app.py")).toBe("api/app.py");
    expect(projectPath("/vercel/path0/src/main.tsx")).toBe("src/main.tsx");
    expect(pythonLocation('File "/usr/lib/python3.11/runpy.py", line 1\nFile "/opt/render/project/src/app.py", line 7')).toEqual({ file: "app.py", line: 7 });
  });
});
