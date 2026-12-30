import path from "node:path";
import { readBytes, readCapped, type ScanResult } from "./scan.js";

// What the rules know about Python projects: which packages the code imports,
// which file holds the web app, and which Python version the pinned packages
// can be installed on. Nothing here ever runs the project's code.

const SOURCE_BYTES = 128 * 1024;
const MAX_PYTHON_FILES = 200;

const dirOf = (file: string) => (file.includes("/") ? path.posix.dirname(file) : ".");
const inDir = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const NOT_THE_APP = /(^|\/)(tests?|docs?|examples?|migrations|notebooks?)\//;

export const normalisePackage = (name: string) => name.toLowerCase().replace(/[_.]+/g, "-");

/** Every .py file in a folder and below it, leaving out tests and docs. */
export function pythonFiles(scan: ScanResult, dir: string): string[] {
  return scan.files
    .map((file) => file.path)
    .filter((file) => file.endsWith(".py") && (dir === "." || file.startsWith(`${dir}/`)) && !NOT_THE_APP.test(file))
    .slice(0, MAX_PYTHON_FILES);
}

// --- Finding the web app -----------------------------------------------------

export type PythonFramework = "fastapi" | "flask";

// "app = Flask(__name__)" means gunicorn must be told app:app, not app:application.
// Only a line with no indentation counts: an app made inside a function isn't
// something a server can import.
export function appVariable(text: string, framework: PythonFramework): string | null {
  const made = framework === "fastapi" ? "FastAPI" : "Flask";
  const direct = text.match(new RegExp(`^([A-Za-z_]\\w*)\\s*(?::\\s*[\\w.]+\\s*)?=\\s*(?:\\w+\\.)?${made}\\s*\\(`, "m"));
  if (direct) return direct[1];
  // The app factory pattern: "def create_app():" returns the app instead.
  if (framework === "flask" && /^def\s+create_app\s*\(/m.test(text)) return "create_app()";
  return null;
}

export type PythonEntry = { file: string; module: string; variable: string };

const ENTRY_NAMES = ["main.py", "app.py", "wsgi.py", "server.py"];

/** The file and variable a server should load, looking in the usual places first. */
export function findPythonEntry(scan: ScanResult, dir: string, framework: PythonFramework): PythonEntry | null {
  const files = pythonFiles(scan, dir);
  const usual = ENTRY_NAMES.map((name) => inDir(dir, name)).filter((file) => files.includes(file));
  const beside = files.filter((file) => dirOf(file) === dir && !usual.includes(file));
  const oneDown = files.filter((file) => dirOf(dirOf(file)) === dir && dirOf(file) !== dir && ENTRY_NAMES.includes(path.posix.basename(file)));

  for (const file of [...usual, ...beside, ...oneDown]) {
    const variable = appVariable(readCapped(scan.root, file, SOURCE_BYTES), framework);
    if (!variable) continue;
    const relative = dir === "." ? file : file.slice(dir.length + 1);
    const module = relative.replace(/\.py$/, "").replaceAll("/", ".");
    if (/^\w+(\.\w+)*$/.test(module)) return { file, module, variable };
  }
  return null;
}

/** A Flask or FastAPI app in a project with no requirements.txt or pyproject.toml. */
export function findUnlistedPythonApp(scan: ScanResult): { dir: string; framework: PythonFramework } | null {
  const dirs = [...new Set(pythonFiles(scan, ".").map(dirOf))].filter((dir) => dir.split("/").length <= 2).sort((a, b) => a.length - b.length);
  for (const dir of dirs) {
    for (const framework of ["fastapi", "flask"] as const) {
      const entry = findPythonEntry(scan, dir, framework);
      if (entry) return { dir, framework };
    }
  }
  return null;
}

// --- Imports -----------------------------------------------------------------

const STDLIB = new Set(
  ("__future__ abc argparse array ast asyncio atexit base64 binascii bisect builtins bz2 calendar cgi cmath cmd code codecs collections " +
    "colorsys concurrent configparser contextlib contextvars copy csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest " +
    "email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext " +
    "glob graphlib grp gzip hashlib heapq hmac html http imaplib imghdr imp importlib inspect io ipaddress itertools json keyword linecache " +
    "locale logging lzma mailbox marshal math mimetypes mmap modulefinder msvcrt multiprocessing netrc numbers operator optparse os pathlib " +
    "pdb pickle pickletools pkgutil platform plistlib poplib posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc queue quopri " +
    "random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr " +
    "socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tarfile " +
    "telnetlib tempfile termios test textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle " +
    "types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc " +
    "zipapp zipfile zipimport zlib zoneinfo").split(" "),
);

// Where the name you import isn't the name you install.
const PIP_NAMES: Record<string, string> = {
  bs4: "beautifulsoup4", crypto: "pycryptodome", cv2: "opencv-python-headless", dateutil: "python-dateutil", docx: "python-docx",
  dotenv: "python-dotenv", faiss: "faiss-cpu", fitz: "pymupdf", jose: "python-jose", jwt: "pyjwt", magic: "python-magic",
  multipart: "python-multipart", mysqldb: "mysqlclient", pil: "pillow", psycopg2: "psycopg2-binary", serial: "pyserial",
  skimage: "scikit-image", sklearn: "scikit-learn", yaml: "pyyaml", "google-generativeai": "google-generativeai", "google-genai": "google-genai",
};

// Other packages that also provide the module, as a start of their name.
const ALSO_PROVIDED_BY: Record<string, string[]> = {
  cv2: ["opencv-"], psycopg2: ["psycopg2"], faiss: ["faiss"], pil: ["pillow"], crypto: ["pycrypto"], tensorflow: ["tensorflow"],
  google: ["google"], dotenv: ["dotenv", "uvicorn[", "pydantic-settings", "langchain-community"], jwt: ["flask-jwt", "python-jose"],
  // Installed along with a bigger package.
  werkzeug: ["flask"], jinja2: ["flask", "torch"], click: ["flask", "uvicorn"], itsdangerous: ["flask"], markupsafe: ["flask", "jinja2"], blinker: ["flask"],
  starlette: ["fastapi"], pydantic: ["fastapi", "langchain", "openai", "groq", "anthropic"], "typing-extensions": ["fastapi", "pydantic", "torch", "sqlalchemy"],
  anyio: ["fastapi", "starlette", "httpx"], httpx: ["openai", "groq", "anthropic", "gradio"],
  numpy: ["pandas", "scikit-learn", "scipy", "matplotlib", "seaborn", "tensorflow", "opencv-", "xgboost", "lightgbm", "transformers", "faiss", "streamlit", "gradio", "langchain-community"],
  scipy: ["scikit-learn", "xgboost", "lightgbm"], joblib: ["scikit-learn"], threadpoolctl: ["scikit-learn"],
  pandas: ["seaborn", "streamlit", "gradio"], matplotlib: ["seaborn", "ultralytics"], pillow: ["matplotlib", "streamlit", "gradio", "torchvision"],
  requests: ["streamlit", "langchain", "huggingface-hub", "tensorflow", "spacy", "tweepy", "google-api"],
  sqlalchemy: ["flask-sqlalchemy", "langchain", "sqlmodel"], "python-dateutil": ["pandas", "matplotlib"], dateutil: ["pandas", "matplotlib"],
  keras: ["tensorflow"], torch: ["sentence-transformers", "ultralytics", "easyocr"], transformers: ["sentence-transformers"],
  "langchain-core": ["langchain"], "langchain-text-splitters": ["langchain"], wtforms: ["flask-wtf"], bson: ["pymongo", "motor"], pymongo: ["motor", "flask-pymongo"],
  tqdm: ["openai", "transformers", "nltk", "spacy"], yaml: ["transformers", "uvicorn[", "langchain"],
};

// Packages we know by name, so a missing one is certainly a missing one.
const WELL_KNOWN = new Set(
  ("flask fastapi numpy pandas scipy matplotlib seaborn requests joblib torch tensorflow keras transformers flask-cors flask-sqlalchemy " +
    "flask-login flask-wtf flask-migrate flask-bcrypt flask-jwt-extended flask-pymongo flask-mysqldb flask-mail flask-restful flask-socketio " +
    "sqlalchemy pymongo motor redis openai groq anthropic cohere langchain langchain-community langchain-openai langchain-groq streamlit gradio " +
    "nltk spacy xgboost lightgbm catboost httpx aiohttp passlib bcrypt jinja2 pydantic uvicorn pymysql chromadb pinecone plotly tqdm " +
    "statsmodels textblob pyttsx3 gtts openpyxl xlrd reportlab stripe twilio boto3 sentence-transformers huggingface-hub mlflow").split(" "),
);

export type PythonImport = { module: string; top: string; file: string; line: number; atTop: boolean };

/** Every import in one file, exactly where it's written. */
export function importsOf(scan: ScanResult, file: string): PythonImport[] {
  const found: PythonImport[] = [];
  readCapped(scan.root, file, SOURCE_BYTES).split(/\r?\n/).forEach((text, index) => {
    const add = (module: string) =>
      found.push({ module, top: module.split(".")[0], file, line: index + 1, atTop: !/^\s/.test(text) });
    const from = text.match(/^\s*from\s+(\.*[\w.]*)\s+import\s+(.+)/);
    if (from) {
      add(from[1]);
      // "from . import routes" and "from package import module" name a file too.
      for (const name of from[2].replace(/[()#].*/, "").split(",")) {
        const item = name.trim().split(/\s+/)[0];
        if (/^\w+$/.test(item)) found.push({ module: `${from[1]}${from[1].endsWith(".") ? "" : "."}${item}`, top: from[1].split(".")[0], file, line: index + 1, atTop: !/^\s/.test(text) });
      }
      return;
    }
    const plain = text.match(/^\s*import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)\s*(?:#.*|;.*)?$/);
    if (plain) for (const name of plain[1].split(",")) add(name.trim().split(/\s+/)[0]);
  });
  return found;
}

/** The project file an import points at, or null when it's an installed package. */
function localFile(scan: ScanResult, dir: string, item: PythonImport): string | null {
  const dots = item.module.match(/^\.+/)?.[0].length ?? 0;
  const parts = item.module.slice(dots).split(".").filter(Boolean).join("/");
  const bases: string[] = [];
  if (dots > 0) {
    let base = dirOf(item.file);
    for (let up = 1; up < dots; up += 1) base = dirOf(base);
    bases.push(base);
  } else {
    bases.push(dir, dirOf(item.file));
  }
  for (const base of bases) {
    for (const name of parts ? [`${parts}.py`, `${parts}/__init__.py`] : ["__init__.py"]) {
      const file = inDir(base, name);
      if (scan.byPath.has(file)) return file;
    }
  }
  return null;
}

function isLocal(scan: ScanResult, dir: string, item: PythonImport): boolean {
  if (item.module.startsWith(".")) return true;
  return [dir, dirOf(item.file)].some((base) => scan.byPath.has(inDir(base, `${item.top}.py`)) || scan.dirs.has(inDir(base, item.top)));
}

/** The files that really run: the entry file and everything it imports. */
export function reachableFiles(scan: ScanResult, dir: string, entry: string): string[] {
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length > 0 && seen.size < MAX_PYTHON_FILES) {
    for (const item of importsOf(scan, queue.shift()!)) {
      const file = localFile(scan, dir, item);
      if (file && !seen.has(file)) {
        seen.add(file);
        queue.push(file);
      }
    }
  }
  return [...seen];
}

export type PythonPackage = { pip: string; module: string; file: string; line: number; atTop: boolean; known: boolean };

/** The packages these files import, by the name you install them with. */
export function packagesIn(scan: ScanResult, dir: string, files: string[]): PythonPackage[] {
  const packages = new Map<string, PythonPackage>();
  for (const file of files) {
    for (const item of importsOf(scan, file)) {
      if (!item.top || STDLIB.has(item.top) || isLocal(scan, dir, item)) continue;
      let module = normalisePackage(item.top);
      if (module === "google") {
        const parts = normalisePackage(item.module);
        module = ["google-generativeai", "google-genai"].find((name) => parts.startsWith(name)) ?? "";
        if (!module) continue; // Many packages share "google", so we can't tell.
      }
      const pip = PIP_NAMES[module] ?? module;
      const known = module in PIP_NAMES || WELL_KNOWN.has(module);
      const before = packages.get(pip);
      if (!before || (!before.atTop && item.atTop)) packages.set(pip, { pip, module, file, line: item.line, atTop: item.atTop, known });
    }
  }
  return [...packages.values()];
}

// --- requirements.txt ----------------------------------------------------------

export type Requirements = {
  file: string;
  names: Map<string, string | null>; // Package name to its "==" version, if pinned.
  complete: boolean; // False when it pulls in other files or links we don't follow.
};

export function readRequirements(scan: ScanResult, dir: string): Requirements | null {
  const file = inDir(dir, "requirements.txt");
  if (!scan.byPath.has(file)) return null;
  const names = new Map<string, string | null>();
  let complete = true;
  for (const raw of readCapped(scan.root, file, 256 * 1024).split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*/, "").trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9][\w.-]*)\s*(\[[^\]]*\])?\s*(?:[=~]=\s*([\d.]+))?/);
    if (!match || /^(-|\.|git\+|https?:)/.test(line) || line.includes("://")) {
      if (!/^--?(extra-)?index-url|^-i\b|^--find-links/.test(line)) complete = false;
      continue;
    }
    names.set(normalisePackage(match[1]) + (match[2] ? "[" : ""), match[3]?.replace(/\.$/, "") ?? null);
  }
  return { file, names, complete };
}

export function isInstalled(requirements: Requirements, item: PythonPackage): boolean {
  const starts = [...(ALSO_PROVIDED_BY[item.module] ?? []), ...(ALSO_PROVIDED_BY[item.pip] ?? [])];
  return [...requirements.names.keys()].some((name) => {
    const plain = name.replace("[", "");
    return plain === item.pip || plain === item.module || starts.some((start) => name.startsWith(start));
  });
}

/** A starting requirements.txt, from the imports in every .py file. */
export function suggestRequirements(scan: ScanResult, dir: string, framework: string, server: string | null): string {
  const files = pythonFiles(scan, dir);
  const names = new Set([normalisePackage(framework), ...(server ? [server] : [])]);
  for (const item of packagesIn(scan, dir, files)) names.add(item.pip);
  const text = files.map((file) => readCapped(scan.root, file, SOURCE_BYTES)).join("\n");
  if (/\bJinja2Templates\b/.test(text)) names.add("jinja2");
  if (framework.toLowerCase() === "fastapi" && /\b(Form|UploadFile|File)\s*\(|:\s*UploadFile\b/.test(text)) names.add("python-multipart");
  // A pickled model needs its library, even if no file imports it.
  if (modelFiles(scan, dir).some((file) => readBytes(scan.root, file, MODEL_BYTES).includes("sklearn"))) names.add("scikit-learn");
  return `${[...names].filter((name) => /^[a-z0-9][a-z0-9.-]*$/.test(name)).join("\n")}\n`;
}

// --- Saved models --------------------------------------------------------------

export const MODEL_BYTES = 4 * 1024 * 1024;

export function modelFiles(scan: ScanResult, dir: string): string[] {
  return scan.files.map((file) => file.path).filter((file) => /\.(pkl|pickle|joblib|sav)$/i.test(file) && (dir === "." || file.startsWith(`${dir}/`))).slice(0, 10);
}

// Modules scikit-learn renamed in 0.22 and removed in 0.24, from its own list
// (sklearn/_build_utils/deprecated_modules.py). A model saved with one of these
// names can't be opened by any later version.
const REMOVED_SKLEARN = new RegExp(
  "sklearn\\.(?:" +
    [
      "ensemble\\.(?:bagging|base|forest|gradient_boosting|iforest|voting|weight_boosting)",
      "tree\\.(?:tree|export)",
      "neural_network\\.(?:rbm|multilayer_perceptron)",
      "cluster\\.(?:affinity_propagation_|bicluster|birch|dbscan_|hierarchical|k_means_|mean_shift_|optics_|spectral)",
      "mixture\\.(?:base|gaussian_mixture|bayesian_mixture)",
      "covariance\\.(?:empirical_covariance_|shrunk_covariance_|robust_covariance|graph_lasso_|elliptic_envelope)",
      "cross_decomposition\\.(?:cca_|pls_)",
      "svm\\.(?:base|classes)",
      "decomposition\\.(?:base|dict_learning|factor_analysis|fastica_|incremental_pca|kernel_pca|nmf|online_lda|pca|sparse_pca|truncated_svd)",
      "gaussian_process\\.(?:gpr|gpc)",
      "feature_extraction\\.(?:dict_vectorizer|hashing|stop_words)",
      "linear_model\\.(?:base|bayes|coordinate_descent|huber|least_angle|logistic|omp|passive_aggressive|perceptron|ransac|ridge|sag|stochastic_gradient|theil_sen)",
      "neighbors\\.(?:ball_tree|base|classification|dist_metrics|graph|kd_tree|kde|lof|nca|nearest_centroid|regression|unsupervised)",
      "manifold\\.(?:isomap|locally_linear|mds|spectral_embedding_|t_sne)",
      "semi_supervised\\.label_propagation",
      "preprocessing\\.(?:data|label)",
      "feature_selection\\.(?:base|from_model|mutual_info|rfe|univariate_selection|variance_threshold)",
    ].join("|") +
    ")(?![\\w.])",
);

export type ModelInfo = { sklearn: boolean; removedModule: string | null; savedWith: string | null };

/** Reads names out of a saved model as plain bytes. It is never unpickled. */
export function inspectModel(scan: ScanResult, file: string): ModelInfo {
  const text = readBytes(scan.root, file, MODEL_BYTES).toString("latin1");
  return {
    sklearn: text.includes("sklearn"),
    removedModule: text.match(REMOVED_SKLEARN)?.[0] ?? null,
    savedWith: text.match(/_sklearn_version[^\d]{1,12}(\d+\.\d+(?:\.\d+)?)/)?.[1] ?? null,
  };
}

export function versionBelow(version: string, limit: string): boolean {
  const a = version.split(".").map(Number);
  const b = limit.split(".").map(Number);
  for (let index = 0; index < 4; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

// --- Python version --------------------------------------------------------------

// From each package version on, the lowest and highest Python 3 it has a
// ready-made Linux build for (checked on PyPI). Outside that range, pip tries to
// compile it, which usually fails on a free host.
const PYTHON_RANGES: Record<string, [from: string, min: number, max: number][]> = {
  numpy: [["1.14.5", 7, 7], ["1.17.3", 7, 8], ["1.19.3", 7, 9], ["1.21.2", 7, 10], ["1.22.0", 8, 10], ["1.23.2", 8, 11], ["1.25.0", 9, 11], ["1.26.0", 9, 12], ["2.1.0", 10, 13], ["2.3.0", 11, 13], ["2.3.2", 11, 14], ["2.5.0", 12, 14]],
  "scikit-learn": [["0.19.2", 7, 7], ["0.22", 7, 8], ["0.24.0", 7, 9], ["1.0.2", 7, 10], ["1.1.0", 8, 10], ["1.1.3", 8, 11], ["1.3.1", 8, 12], ["1.4.0", 9, 12], ["1.5.2", 9, 13], ["1.7.0", 10, 13], ["1.7.2", 10, 14], ["1.8.0", 11, 14], ["1.10.0", 12, 15]],
  pandas: [["0.23.2", 7, 7], ["0.25.2", 7, 8], ["1.1.3", 7, 9], ["1.3.3", 7, 10], ["1.4.0", 8, 10], ["1.5.0", 8, 11], ["2.1.0", 9, 11], ["2.1.1", 9, 12], ["2.2.3", 9, 13], ["2.3.3", 9, 14], ["3.0.0", 11, 14]],
  scipy: [["1.1.0", 7, 7], ["1.3.2", 7, 8], ["1.5.4", 7, 9], ["1.7.2", 7, 10], ["1.8.0", 8, 10], ["1.9.2", 8, 11], ["1.11.1", 9, 11], ["1.11.2", 9, 12], ["1.14.0", 10, 12], ["1.14.1", 10, 13], ["1.16.0", 11, 13], ["1.16.1", 11, 14], ["1.18.0", 12, 14]],
  matplotlib: [["2.2.2", 7, 7], ["3.1.2", 7, 8], ["3.3.3", 7, 9], ["3.5.0", 7, 10], ["3.6.0", 8, 11], ["3.7.3", 8, 12], ["3.8.0", 9, 12], ["3.9.2", 9, 13], ["3.10.0", 10, 13], ["3.10.5", 10, 14], ["3.11.0", 11, 14]],
  "pydantic-core": [["0.1.0", 7, 10], ["0.7.0", 7, 11], ["2.1.2", 7, 12], ["2.15.0", 8, 12], ["2.20.0", 8, 13], ["2.28.0", 9, 13], ["2.35.0", 9, 14], ["2.47.0", 10, 14]],
  tensorflow: [["1.13.1", 7, 7], ["2.2.0", 7, 8], ["2.5.0", 7, 9], ["2.8.0", 7, 10], ["2.11.1", 8, 10], ["2.12.0", 8, 11], ["2.14.0", 9, 11], ["2.16.1", 9, 12], ["2.20.0", 9, 13], ["2.21.0", 10, 13]],
  torch: [["1.0.0", 7, 7], ["1.4.0", 7, 8], ["1.7.1", 7, 9], ["1.11.0", 7, 10], ["1.13.0", 7, 11], ["2.0.0", 8, 11], ["2.2.0", 8, 12], ["2.5.0", 9, 13], ["2.9.0", 10, 14]],
  "psycopg2-binary": [["2.7.5", 7, 7], ["2.8.4", 7, 8], ["2.8.6", 7, 9], ["2.9.1", 7, 10], ["2.9.5", 7, 11], ["2.9.9", 7, 12], ["2.9.10", 8, 13], ["2.9.11", 9, 14]],
  pillow: [["5.2.0", 7, 7], ["6.2.1", 7, 8], ["8.0.0", 7, 9], ["8.3.2", 7, 10], ["9.2.0", 7, 11], ["10.0.0", 8, 12], ["10.4.0", 8, 13], ["11.0.0", 9, 13], ["11.3.0", 9, 14], ["12.0.0", 10, 14]],
};

// Render wants a full version number, so each one here is a real release.
const RELEASES: Record<number, string> = { 7: "3.7.17", 8: "3.8.20", 9: "3.9.21", 10: "3.10.16", 11: "3.11.11", 12: "3.12.8", 13: "3.13.1", 14: "3.14.0" };
const USUAL = 12;

/**
 * The Python version to ask Render for, or null when the project already says.
 * 3.12 unless a pinned package can't be installed on it.
 */
export function pythonVersionFor(scan: ScanResult, dir: string): string | null {
  if (scan.byPath.has(inDir(dir, ".python-version"))) return null; // Render reads this file itself.
  if (scan.byPath.has(inDir(dir, "runtime.txt"))) {
    const asked = readCapped(scan.root, inDir(dir, "runtime.txt"), 1024).match(/python-3\.(\d{1,2})(\.\d+)?/);
    if (asked && RELEASES[Number(asked[1])]) return asked[2] ? `3.${asked[1]}${asked[2]}` : RELEASES[Number(asked[1])];
  }

  let min = 7;
  let max = 14;
  for (const [name, version] of readRequirements(scan, dir)?.names ?? []) {
    const ranges = version ? PYTHON_RANGES[name.replace("[", "")] : undefined;
    const range = ranges?.filter(([from]) => !versionBelow(version!, from)).at(-1);
    if (!range) continue;
    min = Math.max(min, range[1]);
    max = Math.min(max, range[2]);
  }
  if (min > max) return RELEASES[USUAL]; // The pins contradict each other, so no version fits them all.
  return RELEASES[Math.min(Math.max(USUAL, min), max)];
}
