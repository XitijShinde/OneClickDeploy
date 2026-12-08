import { anthropicProvider, defaultCreateMessage, type CreateMessage } from "./anthropic.js";
import { defaultGenerateContent, defaultStreamGenerateContent, geminiProvider } from "./gemini.js";
import type { AiProvider } from "./provider.js";

export type { AiChat, AiProvider, AiReply, AiTextRequest, AiTextResult, AskOptions, ToolSpec } from "./provider.js";
export type { CreateMessage } from "./anthropic.js";
export type { GenerateContent, StreamGenerateContent } from "./gemini.js";
export { anthropicProvider, defaultCreateMessage } from "./anthropic.js";
export { geminiProvider, toGeminiSchema } from "./gemini.js";
export { mockEnabled, mockProvider } from "./mock.js";

const DEFAULT_MODELS = { gemini: "gemini-3.5-flash-lite", anthropic: "claude-haiku-5-5" };

// Wraps a caller-supplied Anthropic client, so tests and scripts can inject one.
export function anthropicProviderFrom(createMessage: CreateMessage, model?: string): AiProvider {
  const chosen = model ?? process.env.ANTHROPIC_MODEL ?? process.env.ANALYZER_MODEL ?? DEFAULT_MODELS.anthropic;
  return anthropicProvider(createMessage, chosen);
}

export function providerName(): "gemini" | "anthropic" | "unknown" {
  const name = (process.env.LLM_PROVIDER ?? "gemini").trim().toLowerCase();
  return name === "gemini" || name === "anthropic" ? name : "unknown";
}

// Returns null when no key is set, so the analyzer falls back to the rules.
export function defaultProvider(model?: string): AiProvider | null {
  const name = providerName();

  if (name === "unknown") {
    console.error(`Unknown LLM_PROVIDER "${process.env.LLM_PROVIDER}". Use "gemini" or "anthropic".`);
    return null;
  }

  if (name === "anthropic") {
    const createMessage: CreateMessage | null = defaultCreateMessage();
    if (!createMessage) return null;
    const chosen = model ?? process.env.ANTHROPIC_MODEL ?? process.env.ANALYZER_MODEL ?? DEFAULT_MODELS.anthropic;
    return anthropicProvider(createMessage, chosen);
  }

  const generate = defaultGenerateContent();
  if (!generate) return null;
  // The streaming transport is separate, so a provider without it still works.
  return geminiProvider(
    generate,
    model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODELS.gemini,
    defaultStreamGenerateContent() ?? undefined,
  );
}
