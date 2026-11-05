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

export const ServiceSchema = z.object({
  role: z.enum(ROLES),
  platform: z.enum(PLATFORMS),
  rootDirectory: z.string().min(1).max(200),
  installCommand: z.string().max(200).nullable(),
  buildCommand: z.string().max(200).nullable(),
  outputDirectory: z.string().max(200).nullable(),
  startCommand: z.string().max(200).nullable(),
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

  analysis: z.object({
    source: z.enum(["rules", "rules+claude"]),
    claudeCalls: z.number().int().min(0).max(2),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    cached: z.boolean(),
  }),
});

export type Plan = z.infer<typeof PlanSchema>;
export type Service = z.infer<typeof ServiceSchema>;
export type ProjectType = (typeof PROJECT_TYPES)[number];
export type Platform = (typeof PLATFORMS)[number];

// The only part of a plan Claude is allowed to propose.
export const ClaudeSubmissionSchema = z.object({
  summary: z.string().trim().min(1).max(700),
  projectType: z.enum(PROJECT_TYPES),
  services: z.array(ServiceSchema).min(1).max(5),
  reasons: z.array(shortText).min(1).max(5),
  warnings: z.array(shortText).max(5),
  confidence: z.enum(["high", "medium", "low"]),
});

export type ClaudeSubmission = z.infer<typeof ClaudeSubmissionSchema>;
