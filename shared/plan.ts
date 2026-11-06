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

export const ServiceSchema = z.object({
  role: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  rootDirectory: z.string().min(1).max(200),
  installCommand: z.string().max(200).nullable(),
  buildCommand: z.string().max(200).nullable(),
  outputDirectory: z.string().max(200).nullable(),
  startCommand: z.string().max(200).nullable(),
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
  source: z.enum(["rules", "rules+ai"]),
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

  explanation: ExplanationSchema.optional(),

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
