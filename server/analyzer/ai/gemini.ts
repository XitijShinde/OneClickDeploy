import { jsonSchemaOf, type AiChat, type AiProvider, type AiReply, type AskOptions, type ToolSpec } from "./provider.js";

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

// Injected, so tests never reach the network.
export type GenerateContent = (model: string, body: Record<string, unknown>) => Promise<GeminiResponse>;

export function defaultGenerateContent(): GenerateContent | null {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  return async (model, body) => {
    const response = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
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

export function geminiProvider(generate: GenerateContent, model: string): AiProvider {
  return {
    name: `gemini:${model}`,
    startChat: (system, tools) => new GeminiChat(generate, model, system, tools),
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
