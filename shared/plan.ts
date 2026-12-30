import { z } from "zod";

export const PROJECT_TYPES = [
  "static-html",
  "react-vite",
  "vite-spa",
  "react-cra",
  "nextjs",
  "node-backend",
  "python-backend",
  "fullstack",
  "unknown",
] as const;

export const PLATFORMS = ["vercel", "render", "neon"] as const;
export const ROLES = ["frontend", "backend", "database"] as const;

const shortText = z.string().trim().min(1).max(300);
const longText = z.string().trim().min(1).max(600);
const filePath = z.string().trim().min(1).max(200);

export const RUNTIMES = ["node", "python", "docker", "static"] as const;

export const ServiceSchema = z.object({
  role: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  rootDirectory: z.string().min(1).max(200),
  installCommand: z.string().max(200).nullable(),
  buildCommand: z.string().max(200).nullable(),
  outputDirectory: z.string().max(200).nullable(),
  startCommand: z.string().max(200).nullable(),

  // What Render should build this as. Optional, so older plans still parse.
  runtime: z.enum(RUNTIMES).optional(),

  // Frontend only: the env var that holds the backend URL, so a deploy can
  // set it to the Render URL before the frontend is built.
  apiUrlEnvVar: z.string().max(100).optional(),

  // Set only when the backend needs system packages Render can't install.
  // The text is kept so the user can read what we generated.
  dockerfile: z.string().max(4000).optional(),
  dockerfilePath: z.string().max(200).optional(),

  // From the project's render.yaml. Only the rules set these; an AI answer
  // never can (recommend.ts strips them).
  healthCheckPath: z.string().max(200).optional(),
  // Non-secret settings written in render.yaml, such as PYTHON_VERSION.
  fixedEnv: z.array(z.object({ key: z.string().max(100), value: z.string().max(500) })).max(20).optional(),
});

// What kind of AI or ML project this is, found by the rules from its
// dependencies and files. Optional, so older plans still parse.
export const AI_KINDS = ["chatbot", "rag", "agents", "ml", "vision"] as const;
export const AiProfileSchema = z.object({
  label: shortText, // For example "Chatbot using Groq".
  kinds: z.array(z.enum(AI_KINDS)).max(AI_KINDS.length),
  providers: z.array(z.string().max(40)).max(10), // OpenAI, Gemini, Groq...
  frameworks: z.array(z.string().max(40)).max(10), // LangChain, LlamaIndex, CrewAI...
  vectorStores: z.array(z.string().max(40)).max(10), // FAISS, Chroma, Pinecone...
  mlLibraries: z.array(z.string().max(40)).max(15), // scikit-learn, PyTorch...
  heavy: z.array(z.string().max(40)).max(15), // Too big for a free 512 MB service.
  modelFiles: z.array(filePath).max(10),
});

// The project explanation. Optional, because it is only built when asked for.
export const ExplanationSchema = z.object({
  // Detected stack, grouped by category, for example Frontend or Database.
  stack: z.array(z.object({ category: z.string().max(60), items: z.array(z.string().max(120)).max(12) })).max(8),
  folders: z.array(z.object({ path: filePath, purpose: shortText })).max(25),
  files: z.array(z.object({ path: filePath, purpose: shortText })).max(40),
  // Numbered reasoning. Every cited path exists in the uploaded project.
  reasoning: z.array(z.object({ title: shortText, detail: longText, files: z.array(filePath).max(6) })).max(12),
  // The order to deploy in, and what each step needs.
  deploymentSteps: z.array(z.object({ title: shortText, detail: longText })).max(8),
  rejected: z.array(z.object({ option: z.string().max(100), why: shortText })).max(6),
  risks: z.array(shortText).max(6),
  // The short beginner-friendly summary the streaming route types out.
  plainSummary: longText.optional(),
  // One line per hosting choice, for the "Where to host it" card.
  hostingReasons: z
    .array(z.object({ role: z.enum(ROLES), platform: z.enum(PLATFORMS), reason: shortText }))
    .max(5)
    .optional(),
  source: z.enum(["rules", "rules+ai"]),
});

// One deploy-readiness problem found in the uploaded code.
export const FindingSchema = z.object({
  checkId: z.string().min(1).max(60),
  severity: z.enum(["blocker", "warning", "info"]),
  title: shortText,
  file: filePath.optional(),
  line: z.number().int().min(1).optional(),
  evidence: z.string().max(300).optional(),
  fix: shortText,
  autoFixable: z.boolean(),
  plainExplanation: longText.optional(),
  // A file the user can add as it is, such as a missing requirements.txt.
  suggestedFile: z.object({ path: filePath, content: z.string().min(1).max(4000) }).optional(),
});

// How one check went. "not_applicable" means it has nothing to look at here,
// such as a package.json check on a Python project, so it never counts as passed.
export const CHECK_STATUSES = ["pass", "warning", "fail", "not_applicable"] as const;
export const CheckResultSchema = z.object({ id: z.string().min(1).max(60), status: z.enum(CHECK_STATUSES) });

// Deploy readiness. Optional, so plans without it still parse.
export const ReadinessSchema = z.object({
  verdict: z.enum(["ready", "ready_with_warnings", "not_ready"]),
  score: z.number().int().min(0).max(100),
  findings: z.array(FindingSchema).max(50),
  checks: z.array(CheckResultSchema).max(60).optional(), // Missing on older saved plans.
});

export const PlanSchema = z.object({
  projectName: z.string().min(1).max(100),
  projectType: z.enum(PROJECT_TYPES),
  summary: z.string().min(1).max(1000),

  // Main service, kept flat so the deploy code can read it directly.
  platform: z.enum(["vercel", "render"]).nullable(),
  rootDirectory: z.string().max(200),
  installCommand: z.string().max(200).nullable(),
  buildCommand: z.string().max(200).nullable(),
  outputDirectory: z.string().max(200).nullable(),
  startCommand: z.string().max(200).nullable(),

  // Every part of the project, including a backend and database.
  services: z.array(ServiceSchema).max(5),
  databaseType: z.enum(["postgres", "mysql", "mongodb", "sqlite", "unknown"]).nullable(),
  requiredEnvVars: z.array(z.string().max(100)).max(100),

  recommendation: z.object({
    reasons: z.array(shortText).max(8),
    alternatives: z
      .array(z.object({ platform: z.enum(PLATFORMS), why: shortText }))
      .max(4),
  }),

  confidence: z.enum(["high", "medium", "low"]),
  evidence: z.array(shortText).max(20),
  warnings: z.array(shortText).max(20),

  supported: z.boolean(), // Can we deploy this now?
  needsReview: z.boolean(), // Could the analyzer reach a trustworthy answer?
  // The platforms switched on with ENABLED_PLATFORMS when this plan was made.
  // The hosting tiles and the Deploy button both read it.
  enabledPlatforms: z.array(z.enum(PLATFORMS)).max(PLATFORMS.length).optional(),

  explanation: ExplanationSchema.optional(),
  readiness: ReadinessSchema.optional(),

  aiProfile: AiProfileSchema.optional(),
  // Settings that must be typed before Deploy is allowed: AI provider keys
  // and render.yaml's "sync: false" secrets.
  mustSetEnvVars: z.array(z.string().max(100)).max(30).optional(),
  // render.yaml's "generateValue: true" settings, filled with a random value
  // at deploy time, so the user is never asked for them.
  generatedEnvVars: z.array(z.string().max(100)).max(30).optional(),
  // A Render Blueprint for the backend, offered as a download.
  renderYaml: z.string().max(8000).optional(),

  analysis: z.object({
    // "rules+claude" is kept so older saved plans still load.
    source: z.enum(["rules", "rules+claude", "rules+ai"]),
    claudeCalls: z.number().int().min(0).max(4), // AI calls made for this plan.
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    cached: z.boolean(),
    model: z.string().max(100).optional(), // For example "gemini:gemini-2.5-flash".
  }),
});

export type Plan = z.infer<typeof PlanSchema>;
export type Service = z.infer<typeof ServiceSchema>;
export type Explanation = z.infer<typeof ExplanationSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type CheckResult = z.infer<typeof CheckResultSchema>;
export type AiProfile = z.infer<typeof AiProfileSchema>;
export type Readiness = z.infer<typeof ReadinessSchema>;
export type ProjectType = (typeof PROJECT_TYPES)[number];
export type Platform = (typeof PLATFORMS)[number];

// The only part of a plan the AI is allowed to propose.
export const AiSubmissionSchema = z.object({
  summary: z.string().trim().min(1).max(700),
  projectType: z.enum(PROJECT_TYPES),
  services: z.array(ServiceSchema).min(1).max(5),
  reasons: z.array(shortText).min(1).max(5),
  warnings: z.array(shortText).max(5),
  confidence: z.enum(["high", "medium", "low"]),
});

// The only part of an explanation the AI is allowed to propose. The rules own
// the stack, the deployment order, and every fact taken from the files.
export const AiExplanationSchema = z.object({
  files: z.array(z.object({ path: filePath, purpose: shortText })).max(40),
  folders: z.array(z.object({ path: filePath, purpose: shortText })).max(25),
  reasoning: z.array(z.object({ title: shortText, detail: longText, files: z.array(filePath).max(6) })).min(1).max(10),
  rejected: z.array(z.object({ option: z.string().max(100), why: shortText })).max(5),
  risks: z.array(shortText).max(5),
});

export type AiSubmission = z.infer<typeof AiSubmissionSchema>;
export type AiExplanation = z.infer<typeof AiExplanationSchema>;

// Older name, kept so nothing that imports it breaks.
export const ClaudeSubmissionSchema = AiSubmissionSchema;
export type ClaudeSubmission = AiSubmission;

// ---------------------------------------------------------------------------
// Deployment. One record per Deploy click, streamed to the website as it runs.
// ---------------------------------------------------------------------------

export const DEPLOY_STAGES = ["queued", "pushing", "building", "starting", "waking", "live", "failed", "skipped"] as const;

export const DeployEventSchema = z.object({
  role: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  stage: z.enum(DEPLOY_STAGES),
  status: z.enum(["running", "done", "failed", "skipped"]),
  detail: shortText,
  url: z.string().max(300).optional(),
});

// What we created, so a test deploy can be cleaned up later.
export const DeployedServiceSchema = z.object({
  role: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  url: z.string().max(300).optional(),
  serviceId: z.string().max(100).optional(),
  repoName: z.string().max(200).optional(),
  sharedService: z.boolean().optional(), // True when the fallback service was reused.
});

// One line of a build or server log, cleaned and redacted before it is stored.
export const LogLineSchema = z.object({
  service: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  ts: z.string().max(40),
  text: z.string().max(500),
  level: z.enum(["info", "warn", "error"]),
});

// The steps a beginner sees, worked out from the log by rules.
export const FRIENDLY_STAGES = ["code", "install", "build", "start", "live"] as const;

export const FriendlyStageSchema = z.object({
  service: z.enum(ROLES),
  stage: z.enum(FRIENDLY_STAGES),
  message: z.string().max(200),
});

export const CodeFixSchema = z.object({
  file: z.string().max(300),
  before: z.string().max(3000),
  after: z.string().max(3000),
});

// What went wrong and how to fix it, from the known-error rules and the AI.
export const DiagnosisSchema = z.object({
  service: z.enum(ROLES),
  headline: z.string().max(200),
  whatHappened: z.string().max(600),
  file: z.string().max(300).optional(),
  line: z.number().int().positive().optional(),
  fixSteps: z.array(z.string().max(300)).max(4),
  codeFix: CodeFixSchema.optional(),
  confidence: z.enum(["high", "medium", "low"]),
  source: z.enum(["rules", "rules+ai"]),
  errorLines: z.array(z.string().max(500)).max(10).optional(),
});

export const DeploySummarySchema = z.object({
  service: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  message: z.string().max(300),
  url: z.string().max(300).optional(),
  seconds: z.number().int().nonnegative(),
});

export const DeploymentSchema = z.object({
  id: z.string().min(1).max(100),
  projectId: z.string().min(1).max(100),
  projectName: z.string().max(100),
  ownerKey: z.string().min(1).max(200).optional(),
  userId: z.string().min(1).max(200).optional(),
  status: z.enum(["running", "live", "failed"]),
  events: z.array(DeployEventSchema).max(60),
  services: z.array(DeployedServiceSchema).max(5),
  error: z
    .object({
      message: z.string().max(600),
      explanation: z.string().max(1200).optional(),
      logs: z.array(z.string().max(500)).max(150),
    })
    .optional(),
  startedAt: z.string().max(40),
  finishedAt: z.string().max(40).optional(),
  // Saved so the page can show everything again after a refresh.
  logs: z.array(LogLineSchema).max(1500).optional(),
  logsDropped: z.number().int().nonnegative().optional(), // Older lines cut to keep the record small.
  stages: z.array(FriendlyStageSchema).max(60).optional(),
  diagnoses: z.array(DiagnosisSchema).max(5).optional(),
  summaries: z.array(DeploySummarySchema).max(5).optional(),
  // Phase 2 persistent database tracking. True only after DB writes succeed.
  historySaved: z.boolean().optional(),
  persistenceWarning: z.string().max(400).optional(),
});

export type LogLine = z.infer<typeof LogLineSchema>;
export type FriendlyStage = z.infer<typeof FriendlyStageSchema>;
export type FriendlyStageName = (typeof FRIENDLY_STAGES)[number];
export type Diagnosis = z.infer<typeof DiagnosisSchema>;
export type CodeFix = z.infer<typeof CodeFixSchema>;
export type DeploySummary = z.infer<typeof DeploySummarySchema>;
export type DeployEvent = z.infer<typeof DeployEventSchema>;
export type DeployedService = z.infer<typeof DeployedServiceSchema>;
export type Deployment = z.infer<typeof DeploymentSchema>;
export type DeployStage = (typeof DEPLOY_STAGES)[number];
