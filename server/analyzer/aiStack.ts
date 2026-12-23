import path from "node:path";
import type { AiProfile } from "../../shared/plan.js";
import { readCapped, type ScanResult } from "./scan.js";

// Works out whether a project is a chatbot, a RAG app, an agent app, an ML
// model or a computer-vision app, from its dependency files and imports.
// Rules only: the same project always gets the same answer, for 0 tokens.

type Kind = AiProfile["kinds"][number];
type Group = "provider" | "framework" | "vectorStore" | "ml";

type Library = {
  label: string;
  group: Group;
  kinds: Kind[];
  heavy?: boolean; // Too big for a free 512 MB service.
  python?: string[]; // Names in requirements.txt and in Python imports.
  node?: string[]; // Names in package.json and in JS imports.
};

// One row per library. Python names are lowercase, with "-" and "_" treated alike.
export const LIBRARIES: Library[] = [
  // Hosted LLM APIs: the model runs elsewhere, so these are light.
  { label: "OpenAI", group: "provider", kinds: ["chatbot"], python: ["openai", "langchain-openai", "llama-index-llms-openai", "llama-index-embeddings-openai"], node: ["openai", "@langchain/openai"] },
  { label: "Claude", group: "provider", kinds: ["chatbot"], python: ["anthropic", "langchain-anthropic"], node: ["@anthropic-ai/sdk", "@langchain/anthropic"] },
  { label: "Gemini", group: "provider", kinds: ["chatbot"], python: ["google-generativeai", "google-genai", "google.generativeai", "google.genai", "langchain-google-genai"], node: ["@google/generative-ai", "@google/genai"] },
  { label: "Groq", group: "provider", kinds: ["chatbot"], python: ["groq", "langchain-groq"], node: ["groq-sdk", "@langchain/groq"] },
  { label: "Cohere", group: "provider", kinds: ["chatbot"], python: ["cohere"], node: ["cohere-ai"] },
  { label: "Mistral", group: "provider", kinds: ["chatbot"], python: ["mistralai"], node: ["@mistralai/mistralai"] },
  { label: "Hugging Face API", group: "provider", kinds: ["chatbot"], python: ["huggingface-hub", "huggingface_hub"], node: ["@huggingface/inference"] },
  // A local model server: it can't run on a free web service at all.
  { label: "Ollama", group: "provider", kinds: ["chatbot"], heavy: true, python: ["ollama"], node: ["ollama"] },

  // LLM frameworks.
  { label: "LangChain", group: "framework", kinds: ["chatbot"], python: ["langchain", "langchain-core", "langchain-community", "langchain-openai", "langchain-google-genai", "langchain-groq"], node: ["langchain", "@langchain/core", "@langchain/openai"] },
  { label: "LlamaIndex", group: "framework", kinds: ["chatbot", "rag"], python: ["llama-index", "llama_index", "llama-index-core"], node: ["llamaindex"] },
  { label: "LangGraph", group: "framework", kinds: ["agents"], python: ["langgraph"], node: ["@langchain/langgraph"] },
  { label: "CrewAI", group: "framework", kinds: ["agents"], python: ["crewai"] },
  { label: "AutoGen", group: "framework", kinds: ["agents"], python: ["autogen", "pyautogen", "autogen-agentchat"] },

  // Vector stores. Pinecone, Qdrant and Weaviate are hosted; FAISS and Chroma
  // keep the index on the service's own disk.
  { label: "FAISS", group: "vectorStore", kinds: ["rag"], python: ["faiss-cpu", "faiss", "faiss-gpu"] },
  { label: "Chroma", group: "vectorStore", kinds: ["rag"], python: ["chromadb"], node: ["chromadb"] },
  { label: "Pinecone", group: "vectorStore", kinds: ["rag"], python: ["pinecone", "pinecone-client"], node: ["@pinecone-database/pinecone"] },
  { label: "Qdrant", group: "vectorStore", kinds: ["rag"], python: ["qdrant-client"], node: ["@qdrant/js-client-rest"] },
  { label: "Weaviate", group: "vectorStore", kinds: ["rag"], python: ["weaviate-client", "weaviate"], node: ["weaviate-client"] },

  // Classic ML: small enough for a free service.
  { label: "scikit-learn", group: "ml", kinds: ["ml"], python: ["scikit-learn", "sklearn"] },
  { label: "XGBoost", group: "ml", kinds: ["ml"], python: ["xgboost"] },
  { label: "LightGBM", group: "ml", kinds: ["ml"], python: ["lightgbm"] },
  { label: "ONNX Runtime", group: "ml", kinds: ["ml"], python: ["onnxruntime"], node: ["onnxruntime-node"] },

  // Deep learning: hundreds of MB to install and to load.
  { label: "PyTorch", group: "ml", kinds: ["ml"], heavy: true, python: ["torch", "torchvision", "torchaudio"] },
  { label: "TensorFlow", group: "ml", kinds: ["ml"], heavy: true, python: ["tensorflow", "tensorflow-cpu", "keras", "tf-keras"], node: ["@tensorflow/tfjs-node"] },
  { label: "Transformers", group: "ml", kinds: ["ml"], heavy: true, python: ["transformers"] },
  { label: "sentence-transformers", group: "ml", kinds: ["rag"], heavy: true, python: ["sentence-transformers", "sentence_transformers"] },

  // Computer vision.
  { label: "OpenCV", group: "ml", kinds: ["vision"], python: ["opencv-python", "opencv-python-headless", "opencv-contrib-python", "cv2"] },
  { label: "YOLO", group: "ml", kinds: ["vision"], heavy: true, python: ["ultralytics"] },
  { label: "MediaPipe", group: "ml", kinds: ["vision"], python: ["mediapipe"] },
  { label: "EasyOCR", group: "ml", kinds: ["vision"], heavy: true, python: ["easyocr"] },
];

export const MODEL_FILE = /\.(pkl|pickle|joblib|h5|keras|pt|pth|onnx|safetensors|tflite|pb)$/i;

const MAX_SOURCE_FILES = 400;
const SOURCE_BYTES = 64 * 1024;

const normalise = (name: string) => name.toLowerCase().replace(/_/g, "-");
const depth = (file: string) => file.split("/").length - 1;

// Every package name the project depends on or imports, normalised.
function collectNames(scan: ScanResult): { python: Set<string>; node: Set<string> } {
  const python = new Set<string>();
  const node = new Set<string>();

  for (const file of scan.files.filter((f) => depth(f.path) <= 3)) {
    const name = path.posix.basename(file.path).toLowerCase();

    if (/^requirements[\w.-]*\.txt$/.test(name)) {
      for (const line of readCapped(scan.root, file.path, 128 * 1024).split("\n")) {
        const pkg = line.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/)?.[1];
        if (pkg && !line.trim().startsWith("#")) python.add(normalise(pkg));
      }
    } else if (name === "pyproject.toml" || name === "pipfile") {
      // Loose on purpose: a dependency name followed by = or a version, or in quotes.
      for (const match of readCapped(scan.root, file.path, 64 * 1024).matchAll(/(?:^|["'\s])([A-Za-z][A-Za-z0-9._-]+)\s*(?:[=<>~!]|["'])/gm)) {
        python.add(normalise(match[1]));
      }
    } else if (name === "package.json") {
      try {
        const pkg = JSON.parse(readCapped(scan.root, file.path, 256 * 1024));
        for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) node.add(dep.toLowerCase());
      } catch {
        // A broken package.json is reported elsewhere.
      }
    }
  }

  // Imports catch libraries a student forgot to list in requirements.txt.
  const sources = scan.files.filter((f) => /\.(py|js|jsx|ts|tsx|mjs|cjs)$/.test(f.path) && !/(^|\/)(tests?|__tests__)\//.test(f.path));
  for (const file of sources.slice(0, MAX_SOURCE_FILES)) {
    const text = readCapped(scan.root, file.path, SOURCE_BYTES);
    if (file.path.endsWith(".py")) {
      for (const match of text.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) {
        const full = match[1].toLowerCase();
        python.add(normalise(full.split(".")[0]));
        python.add(normalise(full)); // "google.generativeai"
      }
    } else {
      for (const match of text.matchAll(/(?:from\s+|require\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
        const spec = match[1];
        if (spec.startsWith(".") || spec.startsWith("/")) continue;
        const parts = spec.split("/");
        node.add((spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]).toLowerCase());
      }
    }
  }

  return { python, node };
}

const KIND_ORDER: Kind[] = ["rag", "agents", "chatbot", "vision", "ml"];
const KIND_LABEL: Record<Kind, string> = {
  rag: "RAG app",
  agents: "Multi-agent app",
  chatbot: "Chatbot",
  vision: "Computer-vision app",
  ml: "ML model app",
};

/** The project's AI/ML profile, or null when it uses none of these libraries. */
export function detectAiStack(scan: ScanResult): AiProfile | null {
  const names = collectNames(scan);
  const found = LIBRARIES.filter(
    (library) =>
      (library.python ?? []).some((name) => names.python.has(normalise(name))) ||
      (library.node ?? []).some((name) => names.node.has(name.toLowerCase())),
  );
  const modelFiles = scan.files.filter((file) => MODEL_FILE.test(file.path)).map((file) => file.path).slice(0, 10);
  if (found.length === 0 && modelFiles.length === 0) return null;

  const kinds = new Set<Kind>(found.flatMap((library) => library.kinds));
  if (modelFiles.length > 0) kinds.add("ml");
  const labels = (group: Group) => found.filter((library) => library.group === group).map((library) => library.label);
  const providers = labels("provider");
  const frameworks = labels("framework");
  const vectorStores = labels("vectorStore");
  const mlLibraries = labels("ml");

  const ordered = KIND_ORDER.filter((kind) => kinds.has(kind));
  const main = ordered[0];
  const named = [...frameworks, ...providers, ...vectorStores, ...mlLibraries].slice(0, 3);
  const label = named.length > 0 ? `${KIND_LABEL[main]} using ${joinNames(named)}` : KIND_LABEL[main];

  return {
    label,
    kinds: ordered,
    providers,
    frameworks,
    vectorStores,
    mlLibraries,
    heavy: found.filter((library) => library.heavy).map((library) => library.label),
    modelFiles,
  };
}

function joinNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// AI provider and vector-store keys. Without them the app starts but every
// answer fails, so Deploy waits until they are typed. LangSmith tracing keys
// are left out on purpose: they are optional.
const AI_KEY_NAME =
  /^(?:[A-Z0-9]+_)*(OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_AI|GOOGLE_GENAI|GOOGLE|GROQ|COHERE|MISTRAL|HF|HUGGINGFACE|HUGGINGFACEHUB|PINECONE|QDRANT|WEAVIATE|TOGETHER|OPENROUTER|DEEPSEEK|PERPLEXITY)(?:_[A-Z0-9]+)*_(API_KEY|KEY|TOKEN|API_TOKEN)$/;

export function isAiKeyName(name: string): boolean {
  return AI_KEY_NAME.test(name);
}

// The key name each provider's library reads by itself when the code doesn't
// pass one, as LangChain does with OPENAI_API_KEY. "match" spots a key the
// project already reads for that provider under its own name.
const DEFAULT_KEYS: { label: string; key: string; match: RegExp }[] = [
  { label: "OpenAI", key: "OPENAI_API_KEY", match: /OPENAI/ },
  { label: "Claude", key: "ANTHROPIC_API_KEY", match: /ANTHROPIC|CLAUDE/ },
  { label: "Groq", key: "GROQ_API_KEY", match: /GROQ/ },
  { label: "Mistral", key: "MISTRAL_API_KEY", match: /MISTRAL/ },
  { label: "Pinecone", key: "PINECONE_API_KEY", match: /PINECONE/ },
];

/** Provider keys a backend will need that its code never names. */
export function implicitAiKeys(profile: AiProfile | null, envVars: string[]): string[] {
  if (!profile) return [];
  const used = [...profile.providers, ...profile.vectorStores];
  return DEFAULT_KEYS.filter(({ label, match }) => used.includes(label) && !envVars.some((name) => match.test(name))).map(({ key }) => key);
}
