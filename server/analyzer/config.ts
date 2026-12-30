export const LIMITS = {
  uploadBytes: 100 * 1024 * 1024,
  zipEntries: 200_000,
  extractedFiles: 20_000,
  extractedBytes: 300 * 1024 * 1024,
  // Matches pushFileBytes, so a model file the push step accepts isn't refused here.
  fileBytes: 95 * 1024 * 1024,

  // AI limits: these keep cost predictable on any project size.
  aiRounds: 2,
  extraFilesPerRequest: 5,
  bytesPerFile: 8 * 1024,
  totalCodeBytes: 20 * 1024,
  fileTreeBytes: 6 * 1024,
  maxOutputTokens: 800,

  // The explanation is one extra call. It writes far more text than the
  // deployment choice, so it gets its own, larger limits.
  explainCodeBytes: 24 * 1024,
  explainOutputTokens: 3_000,
  explainThinkingBudget: 1_000,
  explainFiles: 40,
  explainFolders: 25,

  // Deploy-readiness checks read source files themselves, with no AI.
  readinessFiles: 800,
  readinessFileBytes: 128 * 1024,
  findingsPerCheck: 10,
  totalFindings: 50,

  // Streaming analysis. One upload gets at most aiCallsPerUpload AI calls.
  aiCallsPerUpload: 2,
  aiTimeoutMs: 20_000,
  summaryOutputTokens: 600,
  summaryThinkingBudget: 0,
  enrichOutputTokens: 1_200,

  // Pushing a backend to the bridge repository. GitHub's blob API refuses
  // anything near 100 MB, and every file costs one API call.
  pushFileBytes: 95 * 1024 * 1024,
  pushFiles: 3_000,

  // Explaining a failed deploy from its build log. One small call.
  failureExplainTokens: 400,

  // Live deploy logs and the one AI diagnosis per failed deploy.
  logPollMs: 2_500,
  logLinesPerDeployment: 1_500,
  diagnosisLogLines: 150,
  diagnosisSnippets: 3,
  diagnosisSnippetLines: 40,
  diagnosisOutputTokens: 1_200,
  codeFixLines: 30,
} as const;

export const IGNORED_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "__MACOSX", "__pycache__", ".venv", "venv", "env",
  "dist", "build", ".next", ".nuxt", "out", ".vercel", ".turbo", ".cache", "coverage",
  ".idea", ".vscode", "target", "vendor",
]);

export const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg", ".mp4", ".mov", ".webm",
  ".mp3", ".wav", ".ogg", ".pdf", ".zip", ".gz", ".tar", ".rar", ".7z", ".exe", ".dll", ".so",
  ".dylib", ".bin", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".sqlite", ".db", ".pyc",
  ".class", ".jar", ".pt", ".pth", ".h5", ".onnx", ".pkl", ".parquet",
]);

const SAFE_ENV_TEMPLATE = /^[\w-]*\.env\.(example|sample|template|dist)$|^(example|sample|template)\.env$/i;

// Database files and dumps hold the project's data: users, emails, password
// hashes. They may be deployed (an app can need its starting data), but their
// contents are never read into an AI request, however small they are.
const DATA_FILE = /\.(db|db3|sqlite|sqlite3|s3db|sl3|db-journal|db-wal|db-shm|sqlite-journal|sqlite-wal|sqlite3-journal|sql|dump|bak|mdb|accdb|rdb|bson|ibd|frm|myd)$/i;

export function isDataFile(filePath: string): boolean {
  return DATA_FILE.test(filePath);
}

export function isSecretFile(filePath: string): boolean {
  const name = filePath.split("/").pop()!.toLowerCase();
  if (SAFE_ENV_TEMPLATE.test(name)) return false;
  return (
    name === ".env" ||
    name.startsWith(".env.") ||
    /\.env$/.test(name) || // config.env and the like hold real values too.
    /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    /^(\.npmrc|\.netrc|\.pypirc|credentials\.json|secrets?\.(json|ya?ml|toml))$/.test(name) ||
    /^(service-?account|firebase-adminsdk).*\.json$/.test(name)
  );
}

// Variables the hosting platform, the shell or the build tool sets by itself.
// The user never has to set these, so they are never listed as required.
const PROVIDED_ENV_VARS = new Set([
  "PORT", "NODE_ENV", "CI", "RENDER", "IS_PULL_REQUEST", "VERCEL",
  "PATH", "HOME", "PWD", "DEV", "PROD", "MODE", "SSR", "BASE_URL",
]);
const PROVIDED_ENV_PREFIXES = ["RENDER_", "VERCEL_"];

export function isPlatformEnvVar(name: string): boolean {
  return PROVIDED_ENV_VARS.has(name) || PROVIDED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function enabledPlatforms(): string[] {
  return (process.env.ENABLED_PLATFORMS ?? "vercel,render")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
}
