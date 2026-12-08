import { z } from "zod";

// One tool the model may call. The schema is also what we validate the answer against.
export type ToolSpec = {
  name: string;
  description: string;
  schema: z.ZodType;
};

export type AiToolCall = { name: string; input: unknown };

export type AiReply = {
  toolCall: AiToolCall | null;
  inputTokens: number;
  outputTokens: number;
};

export type AskOptions = {
  maxOutputTokens: number;
  forceTool?: string; // The model must call this tool and no other.
  thinkingBudget?: number; // Tokens the model may spend thinking, where supported.
};

// One conversation with the model. Each provider keeps history in its own format.
export type AiChat = {
  ask(text: string, options: AskOptions): Promise<AiReply>;
  // Answers the tool call from the previous reply.
  answerTool(text: string, options: AskOptions): Promise<AiReply>;
};

// A plain-text answer that arrives in pieces.
export type AiTextRequest = {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  thinkingBudget?: number;
  signal?: AbortSignal;
};

export type AiTextResult = { text: string; inputTokens: number; outputTokens: number };

export type AiProvider = {
  name: string; // For example "gemini:gemini-3.5-flash-lite".
  startChat(system: string, tools: ToolSpec[]): AiChat;
  // onDelta is called with each piece of text as it arrives.
  streamText(request: AiTextRequest, onDelta: (text: string) => void): Promise<AiTextResult>;
};

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return json;
}
