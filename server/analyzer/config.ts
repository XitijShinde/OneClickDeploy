export const LIMITS = {
  uploadBytes: 100 * 1024 * 1024,
  zipEntries: 200_000,
  extractedFiles: 20_000,
  extractedBytes: 300 * 1024 * 1024,
  fileBytes: 50 * 1024 * 1024,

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

const SAFE_ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/i;

export function isSecretFile(filePath: string): boolean {
  const name = filePath.split("/").pop()!.toLowerCase();
  if (SAFE_ENV_TEMPLATE.test(name)) return false;
  return (
    name === ".env" ||
    name.startsWith(".env.") ||
    /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    /^(\.npmrc|\.netrc|\.pypirc|credentials\.json|secrets?\.(json|ya?ml|toml))$/.test(name) ||
    /^(service-?account|firebase-adminsdk).*\.json$/.test(name)
  );
}

export function enabledPlatforms(): string[] {
  return (process.env.ENABLED_PLATFORMS ?? "vercel")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
}
