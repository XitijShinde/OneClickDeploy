import type { AiChat, AiProvider, AiReply, AiTextResult, ToolSpec } from "./provider.js";

// Set MOCK_AI=true to demo the live stream with no API key and no cost.
// It writes believable text and valid JSON, so the real validation, the real
// merge and every real check still run.

const SENTENCES = [
  "This project is a small web app that runs in the browser.",
  "It is built with React and bundled by Vite, which compiles the source into plain files any host can serve.",
  "The code lives in src/, and package.json lists the dependencies and the build command.",
  "Nothing in the upload runs as a server, so once it is built the site is static.",
  "The readiness checks below list what to fix before it goes live.",
];

// The prompt carries the plan as JSON, so the mock can answer about this
// project rather than inventing a different one.
function projectData(prompt: string): any {
  const start = prompt.indexOf("<project_data>");
  const end = prompt.lastIndexOf("</project_data>");
  if (start < 0 || end < 0) return null;
  const body = prompt.slice(start + "<project_data>".length, end).trim();
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

const PLATFORM_REASON: Record<string, string> = {
  vercel: "Vercel builds the project and serves the finished files, which is what this part needs.",
  render: "Render keeps the process running, which a server has to do to answer requests.",
  neon: "Neon creates the Postgres database and returns a connection URL for the backend.",
};

function enrichmentFor(prompt: string) {
  const data = projectData(prompt);

  return {
    findings: (data?.findings ?? []).slice(0, 10).map((finding: any) => ({
      checkId: String(finding?.checkId ?? ""),
      file: typeof finding?.file === "string" ? finding.file : undefined,
      line: typeof finding?.line === "number" ? finding.line : undefined,
      plainExplanation: `In plain words: ${String(finding?.title ?? "this issue")
        .replace(/^./, (letter: string) => letter.toLowerCase())
        .trim()}, which works on your machine but not on the host.`,
    })),
    hostingReasons: (data?.services ?? []).slice(0, 5).map((service: any) => ({
      role: service?.role,
      platform: service?.platform,
      reason: PLATFORM_REASON[String(service?.platform)] ?? "This platform fits how this part runs.",
    })),
  };
}

export function mockProvider(name = "mock:offline"): AiProvider {
  return {
    name,

    startChat(_system: string, tools: ToolSpec[]): AiChat {
      const answer = (prompt: string): Promise<AiReply> =>
        Promise.resolve({
          toolCall: { name: tools[0]?.name ?? "submit", input: enrichmentFor(prompt) },
          inputTokens: 140,
          outputTokens: 70,
        });
      return { ask: answer, answerTool: answer };
    },

    async streamText(_request, onDelta): Promise<AiTextResult> {
      let text = "";
      for (const sentence of SENTENCES) {
        // Word by word, so the typing effect looks like the real thing.
        for (const word of sentence.split(" ")) {
          const piece = `${word} `;
          text += piece;
          onDelta(piece);
        }
      }
      return { text: text.trim(), inputTokens: 210, outputTokens: 95 };
    },
  };
}

export function mockEnabled(): boolean {
  return (process.env.MOCK_AI ?? "").toLowerCase() === "true";
}
