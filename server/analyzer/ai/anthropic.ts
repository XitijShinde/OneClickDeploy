import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOf, type AiChat, type AiProvider, type AiReply, type AskOptions, type ToolSpec } from "./provider.js";

export type CreateMessage = (
  params: Anthropic.MessageCreateParamsNonStreaming,
) => Promise<Pick<Anthropic.Message, "content" | "usage">>;

export function defaultCreateMessage(): CreateMessage | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const client = new Anthropic();
  return (params) => client.messages.create(params);
}

export function anthropicProvider(createMessage: CreateMessage, model: string): AiProvider {
  return {
    name: `anthropic:${model}`,
    startChat: (system, tools) => new AnthropicChat(createMessage, model, system, tools),

    // Not streamed: one call, then the whole answer is handed over at once.
    // The caller sees one large delta instead of many small ones.
    async streamText(request, onDelta) {
      const response = await createMessage({
        model,
        max_tokens: request.maxOutputTokens,
        system: request.system,
        messages: [{ role: "user", content: request.prompt }],
      });

      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("");
      if (text.length > 0) onDelta(text);

      return { text, inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
    },
  };
}

class AnthropicChat implements AiChat {
  private messages: Anthropic.MessageParam[] = [];
  private tools: Anthropic.Tool[];
  private lastToolUseId: string | null = null;

  constructor(
    private createMessage: CreateMessage,
    private model: string,
    private system: string,
    tools: ToolSpec[],
  ) {
    this.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: jsonSchemaOf(tool.schema) as Anthropic.Tool["input_schema"],
    }));
  }

  ask(text: string, options: AskOptions): Promise<AiReply> {
    this.messages.push({ role: "user", content: text });
    return this.send(options);
  }

  answerTool(text: string, options: AskOptions): Promise<AiReply> {
    this.messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: this.lastToolUseId ?? "missing", content: text }],
    });
    return this.send(options);
  }

  private async send(options: AskOptions): Promise<AiReply> {
    const forced = options.forceTool;
    const response = await this.createMessage({
      model: this.model,
      max_tokens: options.maxOutputTokens,
      system: this.system,
      messages: [...this.messages],
      tools: forced ? this.tools.filter((tool) => tool.name === forced) : this.tools,
      tool_choice: forced ? { type: "tool", name: forced } : { type: "any" },
    });

    this.messages.push({ role: "assistant", content: response.content });
    const toolUse = response.content.find((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
    this.lastToolUseId = toolUse?.id ?? null;

    return {
      toolCall: toolUse ? { name: toolUse.name, input: toolUse.input } : null,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }
}
