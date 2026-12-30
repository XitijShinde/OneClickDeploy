import { LIMITS } from "../../config.js";
import type { Check, Finding } from "../types.js";

// Render's free plan has 512 MB of memory and no GPU. Some machine learning
// libraries use more than that just to load, so the app is stopped before it
// answers a single request.

type Heavy = { names: RegExp; label: string; fix: string; blocker?: boolean };

const HEAVY: Heavy[] = [
  {
    names: /^(ollama|langchain[-_]ollama|llama[-_]index[-_]llms[-_]ollama)$/,
    label: "Ollama",
    blocker: true,
    fix: "Ollama runs the model on your own computer. Switch to a hosted API with a free tier, such as Groq or Gemini, and read its key from an environment variable.",
  },
  {
    names: /^(torch|torchvision|torchaudio)$/,
    label: "PyTorch",
    fix: "If you only run a small model, add \"--extra-index-url https://download.pytorch.org/whl/cpu\" as the first line of requirements.txt to get the smaller CPU build. For large models, call a hosted model API instead.",
  },
  {
    names: /^(tensorflow|tensorflow-gpu|keras)$/,
    label: "TensorFlow",
    fix: "Use tensorflow-cpu, or convert the model to ONNX or TensorFlow Lite and load it with onnxruntime or tflite-runtime, which are far smaller.",
  },
  {
    names: /^(transformers|sentence-transformers|sentence_transformers)$/,
    label: "Hugging Face models",
    fix: "Call the Hugging Face Inference API, or a hosted embeddings API such as Gemini's or OpenAI's, instead of loading the model on the server.",
  },
  {
    names: /^(ultralytics|easyocr|detectron2)$/,
    label: "A vision model",
    fix: "Run detection in the browser (for example with MediaPipe or TensorFlow.js), or on a hosted model API, instead of on the free server.",
  },
];

const REQUIREMENTS = /(^|\/)requirements[\w.-]*\.txt$/;

/** The package name at the start of a requirements line, lower-cased. */
export function requirementName(line: string): string | null {
  const match = line.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return match ? match[1].toLowerCase() : null;
}

export const heavyMl: Check = {
  id: "heavy-ml",
  appliesTo: (context) => context.files.some((file) => REQUIREMENTS.test(file.path)),
  run(context) {
    const findings: Finding[] = [];
    const reported = new Set<string>();

    for (const file of context.files) {
      if (!REQUIREMENTS.test(file.path)) continue;
      file.lines.forEach((line, index) => {
        if (findings.length >= LIMITS.findingsPerCheck) return;
        const name = requirementName(line);
        const heavy = name ? HEAVY.find((item) => item.names.test(name)) : undefined;
        if (!heavy || reported.has(heavy.label)) return;
        reported.add(heavy.label);

        findings.push({
          checkId: "heavy-ml",
          severity: heavy.blocker ? "blocker" : "warning",
          title: heavy.blocker ? "Ollama can't run on a hosted server" : `${heavy.label} may not fit in the free plan's 512 MB`,
          file: file.path,
          line: index + 1,
          evidence: line.trim().slice(0, 200),
          fix: heavy.fix,
          autoFixable: false,
          plainExplanation: heavy.blocker
            ? "Ollama needs the model files and a strong computer next to the app. A free hosted server has 512 MB of memory and no graphics card, so there is nothing for the app to talk to."
            : "The free server has 512 MB of memory and no graphics card. This library and its model can need more than that just to start, and then the server stops the app with an \"out of memory\" error. The build can also take much longer.",
        });
      });
    }

    return findings;
  },
};
