import {
  jsonSchemaOf,
  type AiChat,
  type AiProvider,
  type AiReply,
  type AiTextRequest,
  type AiTextResult,
  type AskOptions,
  type ToolSpec,
} from "./provider.js";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

type GeminiPart = {
  text?: string;
  functionCall?: { name?: string; args?: unknown };
  functionResponse?: { name: string; response: Record<string, unknown> };
};

type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

export type GeminiResponse = {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
};

// Google answers 503 when the model is briefly overloaded. That costs nothing
// and usually passes in a moment, so it is worth asking once more.
const BUSY_WAIT_MS = 1_500;

export async function fetchWhenFree(url: string, init: RequestInit, waitMs = BUSY_WAIT_MS): Promise<Response> {
  const response = await fetch(url, init);
  if (response.status !== 503) return response;
  await response.body?.cancel().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return fetch(url, init);
}

// Injected, so tests never reach the network.
export type GenerateContent = (model: string, body: Record<string, unknown>) => Promise<GeminiResponse>;

export function defaultGenerateContent(): GenerateContent | null {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  return async (model, body) => {
    const response = await fetchWhenFree(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    });

    const data = (await response.json().catch(() => null)) as (GeminiResponse & { error?: { message?: string } }) | null;
    if (!response.ok) {
      const message = String(data?.error?.message ?? response.statusText).slice(0, 200);
      throw new Error(`Gemini returned ${response.status}: ${message}`);
    }
    if (!data) throw new Error("Gemini returned a reply we couldn't read.");
    return data;
  };
}

// The streaming endpoint sends "data: {json}" lines as the answer is written.
// Also injected, so tests never reach the network.
export type StreamGenerateContent = (
  model: string,
  body: Record<string, unknown>,
  onChunk: (chunk: GeminiResponse) => void,
  signal?: AbortSignal,
) => Promise<void>;

export function defaultStreamGenerateContent(): StreamGenerateContent | null {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  return async (model, body, onChunk, signal) => {
    const response = await fetchWhenFree(`${API_BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const message = (await response.text().catch(() => response.statusText)).slice(0, 200);
      throw new Error(`Gemini returned ${response.status}: ${message}`);
    }
    if (!response.body) throw new Error("Gemini returned no stream.");

    const decoder = new TextDecoder();
    let buffer = "";
    for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer = (buffer + decoder.decode(piece, { stream: true })).replace(/\r\n/g, "\n");
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const line = block.split("\n").find((candidate) => candidate.startsWith("data:"));
        const payload = line?.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          onChunk(JSON.parse(payload) as GeminiResponse);
        } catch {
          // A half-written chunk is not worth failing the whole stream over.
        }
      }
    }
  };
}

export function geminiProvider(generate: GenerateContent, model: string, stream?: StreamGenerateContent): AiProvider {
  return {
    name: `gemini:${model}`,
    startChat: (system, tools) => new GeminiChat(generate, model, system, tools),

    async streamText(request: AiTextRequest, onDelta): Promise<AiTextResult> {
      const body = {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: "user", parts: [{ text: request.prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: request.maxOutputTokens,
          ...thinkingConfig(model, request.thinkingBudget),
        },
      };

      const result: AiTextResult = { text: "", inputTokens: 0, outputTokens: 0 };
      const take = (chunk: GeminiResponse) => {
        if (chunk.promptFeedback?.blockReason) {
          throw new Error(`Gemini refused the request (${chunk.promptFeedback.blockReason}).`);
        }
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (typeof part.text === "string" && part.text.length > 0) {
            result.text += part.text;
            onDelta(part.text);
          }
        }
        const usage = chunk.usageMetadata;
        if (usage) {
          result.inputTokens = usage.promptTokenCount ?? result.inputTokens;
          result.outputTokens = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) || result.outputTokens;
        }
      };

      if (stream) {
        await stream(model, body, take, request.signal);
        return result;
      }

      // No streaming transport: ask once and hand over the whole answer.
      take(await generate(model, body));
      return result;
    },
  };
}

// Gemini accepts only a small subset of JSON Schema, so anything else is dropped.
// Our own Zod check still runs on the answer, so dropping limits here is safe.
const KEPT_KEYS = new Set(["type", "description", "enum", "items", "properties", "required", "format"]);

export function toGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return {};
  const input = schema as Record<string, unknown>;

  // Zod writes a nullable field as anyOf [value, null], which Gemini doesn't accept.
  const branches = Array.isArray(input.anyOf) ? (input.anyOf as unknown[]) : null;
  if (branches) {
    const real = branches.filter((branch) => (branch as Record<string, unknown> | null)?.type !== "null");
    const nullable = real.length < branches.length ? { nullable: true } : {};
    if (real.length === 1) return { ...toGeminiSchema(real[0]), ...nullable };
    return { anyOf: real.map(toGeminiSchema), ...nullable };
  }

  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!KEPT_KEYS.has(key)) continue;

    if (key === "type" && Array.isArray(value)) {
      const real = value.filter((name) => name !== "null");
      output.type = real[0] ?? "string";
      if (real.length < value.length) output.nullable = true;
    } else if (key === "properties" && value && typeof value === "object") {
      output.properties = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, toGeminiSchema(child)]),
      );
    } else if (key === "items") {
      output.items = toGeminiSchema(value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

// Gemini 2.5 Pro can't turn thinking off, so a zero budget only goes to other models.
function thinkingConfig(model: string, budget: number | undefined) {
  if (budget === undefined) return {};
  if (/gemini-3/.test(model)) return { thinkingConfig: { thinkingLevel: budget === 0 ? "minimal" : "low" } };
  if (budget === 0 && model.includes("pro")) return {};
  return { thinkingConfig: { thinkingBudget: budget } };
}

class GeminiChat implements AiChat {
  private contents: GeminiContent[] = [];
  private declarations: Record<string, unknown>[];
  private lastToolName: string | null = null;

  constructor(
    private generate: GenerateContent,
    private model: string,
    private system: string,
    tools: ToolSpec[],
  ) {
    this.declarations = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: toGeminiSchema(jsonSchemaOf(tool.schema)),
    }));
  }

  ask(text: string, options: AskOptions): Promise<AiReply> {
    this.contents.push({ role: "user", parts: [{ text }] });
    return this.send(options);
  }

  answerTool(text: string, options: AskOptions): Promise<AiReply> {
    this.contents.push({
      role: "user",
      parts: [{ functionResponse: { name: this.lastToolName ?? "tool", response: { result: text } } }],
    });
    return this.send(options);
  }

  private async send(options: AskOptions): Promise<AiReply> {
    const forced = options.forceTool;
    const functionDeclarations = forced
      ? this.declarations.filter((declaration) => declaration.name === forced)
      : this.declarations;

    const data = await this.generate(this.model, {
      systemInstruction: { parts: [{ text: this.system }] },
      // A copy, so the sent request can't change as the conversation grows.
      contents: [...this.contents],
      tools: [{ functionDeclarations }],
      toolConfig: { functionCallingConfig: { mode: "ANY", ...(forced ? { allowedFunctionNames: [forced] } : {}) } },
      generationConfig: {
        temperature: 0,
        maxOutputTokens: options.maxOutputTokens,
        ...thinkingConfig(this.model, options.thinkingBudget),
      },
    });

    if (data.promptFeedback?.blockReason) {
      throw new Error(`Gemini refused the request (${data.promptFeedback.blockReason}).`);
    }

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    if (parts.length > 0) this.contents.push({ role: "model", parts });

    const call = parts.find((part) => part.functionCall?.name)?.functionCall;
    this.lastToolName = call?.name ?? null;

    const usage = data.usageMetadata ?? {};
    return {
      toolCall: call?.name ? { name: call.name, input: call.args ?? {} } : null,
      inputTokens: usage.promptTokenCount ?? 0,
      outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    };
  }
}
