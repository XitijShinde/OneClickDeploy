// A library of deploy failures we recognise without AI. Each rule is a pattern
// over the log, and a plain explanation with fix steps a beginner can follow.
// Order matters: the first rule that matches wins, so specific problems come
// before the generic "exited with status 1".

export type KnownError = {
  id: string;
  title: string;
  simpleExplanation: string;
  fixSteps: string[];
  file?: string;
  line?: number;
};

type Rule = {
  id: string;
  pattern: RegExp;
  explain: (match: RegExpMatchArray, log: string) => Omit<KnownError, "id">;
};

// Where the platforms put the code, so a log path becomes a project path.
const BUILD_ROOTS = [/^\/opt\/render\/project\/src\//, /^\/vercel\/path\d+\//, /^\/app\//, /^\.\//];

export function projectPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/");
  for (const root of BUILD_ROOTS) path = path.replace(root, "");
  return path;
}

const isOurFile = (path: string) => !/site-packages|dist-packages|node_modules|^\/usr\/|^<|\/lib\/python/.test(path);

/** The last Python traceback frame that is in the user's own code. */
export function pythonLocation(log: string): { file?: string; line?: number } {
  const frames = [...log.matchAll(/File "([^"]+)", line (\d+)/g)].filter((frame) => isOurFile(frame[1]));
  const last = frames.at(-1);
  return last ? { file: projectPath(last[1]), line: Number(last[2]) } : {};
}

/** The first Node stack frame that is in the user's own code. */
function nodeLocation(log: string): { file?: string; line?: number } {
  const frame = [...log.matchAll(/\(?((?:\/|[A-Za-z]:)[^\s():]+\.[cm]?[jt]sx?):(\d+):\d+\)?/g)].find((m) => isOurFile(m[1]));
  return frame ? { file: projectPath(frame[1]), line: Number(frame[2]) } : {};
}

// Python import names that differ from the name you pip install.
const PIP_NAMES: Record<string, string> = {
  cv2: "opencv-python-headless", PIL: "Pillow", sklearn: "scikit-learn", yaml: "PyYAML", dotenv: "python-dotenv",
  bs4: "beautifulsoup4", jwt: "PyJWT", flask_cors: "flask-cors", psycopg2: "psycopg2-binary", dateutil: "python-dateutil",
  google: "the matching google-... package", MySQLdb: "mysqlclient", magic: "python-magic", docx: "python-docx",
};

const RULES: Rule[] = [
  // AI and machine learning failures. They come first because their logs
  // also contain the generic lines later rules look for, such as "no open ports".
  {
    id: "chroma-sqlite",
    pattern: /unsupported version of sqlite3|Chroma requires sqlite3 >= ?3\.35/i,
    explain: () => ({
      title: "Chroma needs a newer SQLite than the server has",
      simpleExplanation: "Chroma stores its data with SQLite, and the server's built-in SQLite is older than Chroma accepts.",
      fixSteps: [
        "Add pysqlite3-binary to requirements.txt.",
        "At the very top of your main file, before importing chromadb, add: __import__(\"pysqlite3\"); import sys; sys.modules[\"sqlite3\"] = sys.modules.pop(\"pysqlite3\")",
        "Or use a hosted vector database such as Pinecone or Chroma Cloud, which also keeps your data after a restart.",
      ],
    }),
  },
  {
    id: "libgl-missing",
    pattern: /libGL\.so\.1|libgthread-2\.0\.so\.0/,
    explain: (_m, log) => ({
      title: "OpenCV needs screen libraries the server doesn't have",
      simpleExplanation: "The normal opencv-python package expects a desktop with a screen. A server has none, so it can't load.",
      fixSteps: ["In requirements.txt, replace opencv-python with opencv-python-headless.", "Upload the project again."],
      ...pythonLocation(log),
    }),
  },
  {
    id: "disk-full",
    pattern: /No space left on device/i,
    explain: () => ({
      title: "The packages are too big for the server's disk",
      simpleExplanation: "Installing your packages filled the disk. Machine learning libraries such as PyTorch, TensorFlow and CUDA builds are several gigabytes.",
      fixSteps: [
        "Remove packages you don't use from requirements.txt.",
        "For PyTorch, add \"--extra-index-url https://download.pytorch.org/whl/cpu\" as the first line of requirements.txt to get the much smaller CPU build.",
        "Or call a hosted model API instead of installing the model.",
      ],
    }),
  },
  {
    id: "gradio-local",
    pattern: /Running on local URL:\s*http:\/\/(127\.0\.0\.1|localhost)/,
    explain: (_m, log) => ({
      title: "Gradio is only listening on its own computer",
      simpleExplanation: "Gradio started on 127.0.0.1:7860, which can't be reached from outside, so the host never found your app.",
      fixSteps: ['Launch with demo.launch(server_name="0.0.0.0", server_port=int(os.environ.get("PORT", 7860))).', 'Add "import os" at the top of the file, then upload the project again.'],
      ...pythonLocation(log),
    }),
  },
  {
    id: "model-file-missing",
    pattern: /(?:No such file or directory: ['"]([^'"]+\.(?:pkl|pickle|joblib|h5|keras|pt|pth|onnx|safetensors|tflite|bin|faiss|index))['"])|could not open (\S+\.(?:faiss|index|bin)) for reading/i,
    explain: (m, log) => ({
      title: `The app can't find ${projectPath(m[1] ?? m[2] ?? "its model file")}`,
      simpleExplanation: "The app loads a saved model or index from a file that isn't in the upload, or it uses a path that only exists on your computer.",
      fixSteps: [
        "Make sure the file is inside the project folder you zipped, and that it isn't listed in .gitignore.",
        "Load it with a path relative to the code, for example os.path.join(os.path.dirname(__file__), \"model.pkl\").",
        "Files over 95 MB can't be uploaded: put them on Hugging Face Hub and download them when the app starts.",
      ],
      ...pythonLocation(log),
    }),
  },
  {
    id: "llm-auth",
    pattern: /AuthenticationError|invalid_api_key|Incorrect API key|API key not valid|API_KEY_INVALID|invalid x-api-key|Invalid API Key|PermissionDenied[^\n]*API key/i,
    explain: (_m, log) => ({
      title: "The AI provider rejected your API key",
      simpleExplanation: "The key the app sent to the AI service is wrong, expired or for a different service, so every AI request is refused.",
      fixSteps: [
        "Create a new key on the provider's website and copy it with no spaces before or after it.",
        "Check you typed it under the right name, such as OPENAI_API_KEY or GROQ_API_KEY.",
        "Deploy again with the new key.",
      ],
      ...pythonLocation(log),
    }),
  },
  {
    id: "llm-quota",
    pattern: /insufficient_quota|You exceeded your current quota|RESOURCE_EXHAUSTED|RateLimitError|rate_limit_exceeded/i,
    explain: (_m, log) => ({
      title: "The AI provider's limit has been reached",
      simpleExplanation: "The key works, but its free requests or credit are used up for now, so the AI service is refusing more.",
      fixSteps: [
        "Wait a minute and try again: free tiers often allow only a few requests per minute.",
        "Check the usage page on the provider's website, and add credit if it says the quota is used up.",
        "Or switch to a provider with a free tier, such as Groq or Gemini.",
      ],
      ...pythonLocation(log),
    }),
  },
  {
    id: "python-module-missing",
    pattern: /ModuleNotFoundError: No module named ['"]([\w.]+)['"]/,
    explain: (m, log) => {
      const top = m[1].split(".")[0];
      const pip = PIP_NAMES[top] ?? top;
      return {
        title: `Python can't find the "${top}" package`,
        simpleExplanation: `Your code imports ${top}, but it isn't listed in requirements.txt, so the server never installed it.`,
        fixSteps: [`Open requirements.txt.`, `Add a new line: ${pip}`, "Save, zip the project again and upload it."],
        ...pythonLocation(log),
      };
    },
  },
  {
    id: "server-command-missing",
    pattern: /\b(gunicorn|uvicorn|waitress-serve|daphne)\b[^\n]*(command not found|: not found|No such file or directory)/,
    explain: (m) => ({
      title: `${m[1]} isn't installed`,
      simpleExplanation: `The server is started with ${m[1]}, but ${m[1]} isn't in requirements.txt, so it was never installed.`,
      fixSteps: ["Open requirements.txt.", `Add a new line: ${m[1]}`, "Save, zip the project again and upload it."],
      file: "requirements.txt",
    }),
  },
  {
    id: "app-object-missing",
    pattern: /Failed to find attribute ['"]?(\w+)['"]? in ['"]?([\w.]+)['"]?|Failed to find application object ['"]?(\w+)['"]?/,
    explain: (m) => ({
      title: "The start command can't find your app",
      simpleExplanation: `The server looked for a variable called ${m[1] ?? m[3] ?? "app"}${m[2] ? ` in ${m[2]}.py` : ""}, but it isn't there.`,
      fixSteps: ["Open the file that creates your app.", "Make sure it has a line like app = Flask(__name__) at the top level, not inside a function.", "Upload the project again."],
      ...(m[2] ? { file: `${m[2].replace(/\./g, "/")}.py` } : {}),
    }),
  },
  {
    id: "wrong-import-path",
    pattern: /Could not resolve ["']([^"']+)["'] from ["']([^"']+)["']|Module not found: (?:Error: )?Can't resolve ['"](\.[^'"]+)['"] in ['"]([^'"]+)['"]/,
    explain: (m) => {
      const target = m[1] ?? m[3];
      const from = m[2] ?? m[4];
      return {
        title: `The file "${target}" can't be found`,
        simpleExplanation: "Your code imports a file that doesn't exist with that exact name. Windows and Mac ignore capital letters in file names, but the build server doesn't.",
        fixSteps: [`Find the file "${target}" in your project.`, "Make the import match its name exactly, including capital letters.", "Upload the project again."],
        ...(from && /\.[cm]?[jt]sx?$/.test(from) ? { file: projectPath(from) } : {}),
      };
    },
  },
  {
    id: "node-module-missing",
    pattern: /Cannot find module ['"]([^'"]+)['"]/,
    explain: (m, log) => {
      const name = m[1];
      if (name.startsWith(".") || name.startsWith("/")) {
        return {
          title: `The file "${name}" can't be found`,
          simpleExplanation: "Your code requires a file that doesn't exist with that exact name. The build server cares about capital letters.",
          fixSteps: [`Check the file "${name}" exists.`, "Make the name in your code match it exactly, including capital letters.", "Upload the project again."],
          ...nodeLocation(log),
        };
      }
      const pkg = name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : name.split("/")[0];
      return {
        title: `The "${pkg}" package isn't installed`,
        simpleExplanation: `Your code uses ${pkg}, but it isn't in the dependencies of package.json, so the server never installed it.`,
        fixSteps: [`On your computer, run: npm install ${pkg}`, "This adds it to package.json.", "Zip the project again and upload it."],
        file: "package.json",
      };
    },
  },
  {
    id: "npm-missing-script",
    pattern: /npm ERR! Missing script: "?(\w+)"?|npm error Missing script: "?(\w+)"?/,
    explain: (m) => {
      const script = m[1] ?? m[2];
      return {
        title: `package.json has no "${script}" script`,
        simpleExplanation: `The server ran npm run ${script}, but package.json doesn't say what "${script}" should do.`,
        fixSteps: ["Open package.json.", `Inside "scripts", add a "${script}" entry, for example "${script === "start" ? "node server.js" : "vite build"}".`, "Upload the project again."],
        file: "package.json",
      };
    },
  },
  {
    id: "no-open-port",
    pattern: /No open ports detected|Port scan timeout|did not open a port|no open HTTP ports/i,
    explain: () => ({
      title: "Your server isn't listening where Render can reach it",
      simpleExplanation: "Render gives your app a port number in the PORT variable. Your app is using a fixed port or only listening on localhost, so Render can't reach it.",
      fixSteps: ["Read the port from the PORT variable, for example port = int(os.environ.get(\"PORT\", 5000)) or process.env.PORT.", "Listen on 0.0.0.0, not localhost or 127.0.0.1.", "Upload the project again."],
    }),
  },
  {
    id: "out-of-memory",
    pattern: /JavaScript heap out of memory|Out of memory|exceeded (its |the )?memory limit|\bKilled\b|exit(ed)? (with )?(status|code) 137/i,
    explain: () => ({
      title: "Your app ran out of memory",
      simpleExplanation: "A free server has only 512 MB of memory. Your app, or something it loads at startup like a big model or dataset, needed more than that.",
      fixSteps: ["Load big files or models only when they are needed, not at startup.", "Use a smaller model or a smaller dataset.", "Remove packages you don't use from requirements.txt or package.json."],
    }),
  },
  {
    id: "python-syntax",
    // Python always prints a File "...py" line first, which tells it apart from Node.
    pattern: /File "[^"]+\.py", line \d+[\s\S]*?^\s*(SyntaxError|IndentationError|TabError): (.+)$/m,
    explain: (m, log) => ({
      title: m[1] === "SyntaxError" ? "There's a typing mistake in your Python code" : "The spacing in your Python code is wrong",
      simpleExplanation: m[1] === "SyntaxError"
        ? `Python couldn't read one of your files: ${m[2].slice(0, 120)}.`
        : "Python uses spaces at the start of lines to group code, and one line has the wrong amount.",
      fixSteps: ["Open the file and go to the line shown.", m[1] === "SyntaxError" ? "Look for a missing bracket, quote or colon on that line or the one above." : "Line it up with the lines around it, using spaces only.", "Run it on your computer to check, then upload again."],
      ...pythonLocation(log),
    }),
  },
  {
    id: "typescript-error",
    pattern: /([\w./-]+\.tsx?)(?:\((\d+),\d+\)|:(\d+):\d+)\s*[:-]\s*error (TS\d+): (.+)/,
    explain: (m) => ({
      title: "TypeScript found a mistake in your code",
      simpleExplanation: `TypeScript checks your code before building, and it stopped at this line: ${m[5].slice(0, 140)}`,
      fixSteps: ["Open the file at the line shown.", "Fix the problem TypeScript describes. Running npm run build on your computer shows the same error.", "Upload the project again."],
      file: projectPath(m[1]),
      line: Number(m[2] ?? m[3]),
    }),
  },
  {
    id: "js-syntax",
    pattern: /SyntaxError: (Unexpected token|Unexpected identifier|Invalid or unexpected token|missing \) after)[^\n]*/,
    explain: (m, log) => ({
      title: "There's a typing mistake in your JavaScript",
      simpleExplanation: `Node couldn't read one of your files: ${m[0].slice(0, 120)}.`,
      fixSteps: ["Open the file at the line shown.", "Look for a missing bracket, comma or quote.", "Upload the project again."],
      ...nodeLocation(log),
    }),
  },
  {
    id: "file-not-found",
    pattern: /FileNotFoundError: \[Errno 2\] No such file or directory: ['"]([^'"]+)['"]|ENOENT: no such file or directory, (?:open|stat|scandir) ['"]([^'"]+)['"]/,
    explain: (m, log) => {
      const missing = m[1] ?? m[2];
      const windows = /^[A-Za-z]:[\\/]|\\/.test(missing);
      return {
        title: `The file "${missing}" isn't there`,
        simpleExplanation: windows
          ? "Your code points to a file on your own Windows computer. The server runs Linux and has no C: drive."
          : "Your code opens a file that wasn't uploaded, or whose name differs in capital letters.",
        fixSteps: windows
          ? ["Put the file inside your project folder.", "Open it with a path relative to your code, for example os.path.join(os.path.dirname(__file__), \"data.csv\").", "Upload the project again."]
          : ["Check the file is inside the project folder you zipped.", "Check the name matches exactly, including capital letters.", "Upload the project again."],
        ...(m[1] ? pythonLocation(log) : nodeLocation(log)),
      };
    },
  },
  {
    id: "runtime-version",
    pattern: /requires a different Python|Requires-Python|The engine "node" is incompatible|Unsupported engine|python_version.*not supported|No matching distribution found for ([\w.-]+)/i,
    explain: (m) => ({
      title: m[1] ? `"${m[1]}" can't be installed` : "Your project needs a different language version",
      simpleExplanation: m[1]
        ? `pip couldn't find a version of ${m[1]} that works here. The name may be misspelled, or the version you pinned doesn't exist for this Python version.`
        : "A package needs a different version of Python or Node than the server is using.",
      fixSteps: m[1]
        ? [`Check the spelling of ${m[1]} in requirements.txt.`, "Remove the exact version number (==...) so pip can pick one that works.", "Upload the project again."]
        : ["Check which version your project needs (python --version or node --version on your computer).", "Set it with a PYTHON_VERSION or NODE_VERSION variable, or relax the version in package.json \"engines\".", "Upload the project again."],
      ...(m[1] ? { file: "requirements.txt" } : {}),
    }),
  },
  {
    id: "env-var-missing",
    pattern: /KeyError: ['"]([A-Z][A-Z0-9_]{2,})['"]|(?:Missing|missing) (?:required )?environment variable:? ['"`]?([A-Z][A-Z0-9_]+)|([A-Z][A-Z0-9_]{2,}) (?:is not set|is not defined in the environment|environment variable is required)/,
    explain: (m, log) => {
      const name = m[1] ?? m[2] ?? m[3];
      return {
        title: `The setting ${name} is missing`,
        simpleExplanation: `Your code reads ${name} from the environment, but it hasn't been set on the server, so it is empty.`,
        fixSteps: [`Add ${name} in the service's Environment settings on the host.`, "Or change the code to use a default, for example os.environ.get(\"NAME\", \"default\").", "Deploy again."],
        ...pythonLocation(log),
      };
    },
  },
  {
    id: "database-unreachable",
    pattern: /could not translate host name|psycopg2\.OperationalError|ECONNREFUSED 127\.0\.0\.1:(5432|3306|27017)|connection refused[^\n]*(5432|3306|27017)|MongoServerSelectionError/i,
    explain: () => ({
      title: "Your app can't reach its database",
      simpleExplanation: "The app tries to connect to a database on your own computer, or DATABASE_URL isn't set. The server can't see your computer.",
      fixSteps: ["Create a hosted database, for example on Neon for Postgres.", "Set DATABASE_URL on the server to its connection address.", "Deploy again."],
    }),
  },
  {
    id: "cors-blocked",
    pattern: /blocked by CORS policy|No 'Access-Control-Allow-Origin' header/i,
    explain: () => ({
      title: "The backend is blocking your website",
      simpleExplanation: "Browsers only let a website call a backend that says it's allowed. Your backend only allows localhost.",
      fixSteps: ["Set FRONTEND_URL on the backend to your website's address.", "In the code, allow origins from FRONTEND_URL instead of localhost.", "Deploy the backend again."],
    }),
  },
  {
    id: "build-timeout",
    pattern: /Build (exceeded|timed out)|exceeded the maximum build (time|duration)|build took longer than/i,
    explain: () => ({
      title: "The build took too long",
      simpleExplanation: "Free plans stop a build that runs too long. Installing very large packages is the usual reason.",
      fixSteps: ["Remove packages you don't use.", "Avoid huge packages such as full tensorflow or torch on a free plan.", "Upload the project again."],
    }),
  },
  {
    id: "spa-refresh-404",
    pattern: /404: NOT_FOUND|Cannot GET \/[\w/-]+/,
    explain: () => ({
      title: "Pages other than the home page show 404",
      simpleExplanation: "Your site changes pages in the browser, but when someone refreshes, the server looks for a real file with that name and finds none.",
      fixSteps: ["For Vercel, add a vercel.json that sends every path to index.html.", "For a Node server, send index.html for any path it doesn't know.", "Deploy again."],
    }),
  },
  {
    id: "exited-with-error",
    pattern: /Exited with status [1-9]\d*|exited with code [1-9]\d*|Command failed with exit code [1-9]\d*|Build failed/i,
    explain: (_m, log) => ({
      title: "Your app stopped with an error",
      simpleExplanation: "A command finished with an error. The lines just before this point in the log usually name the problem.",
      fixSteps: ["Look at the red lines in the technical logs.", "Run the same command on your computer to see the same error.", "Fix it and upload the project again."],
      ...pythonLocation(log),
    }),
  },
];

export const KNOWN_ERROR_IDS = RULES.map((rule) => rule.id);

/** The first known problem in the log, or null when nothing matches. */
export function matchKnownError(lines: string[]): (KnownError & { matchedLine: string }) | null {
  const log = lines.join("\n");
  for (const rule of RULES) {
    const match = log.match(rule.pattern);
    if (!match) continue;
    // A pattern can span lines (a Python traceback); then its last line is the error.
    const matchedLine = (lines.find((line) => rule.pattern.test(line)) ?? match[0].split("\n").at(-1) ?? "").slice(0, 500);
    return { id: rule.id, ...rule.explain(match, log), matchedLine };
  }
  return null;
}
