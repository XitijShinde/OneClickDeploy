import OpenAI from "openai";

// A fake key, for the readiness test only.
const FALLBACK_KEY = "sk-test-000000000000000000000000";

const client = new OpenAI({
  apiKey: import.meta.env.VITE_OPENAI_API_KEY || FALLBACK_KEY,
  dangerouslyAllowBrowser: true,
});

export async function ask(message) {
  const reply = await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: message }] });
  return reply.choices[0].message.content;
}
