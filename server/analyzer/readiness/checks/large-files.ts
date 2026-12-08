import { LIMITS } from "../../config.js";
import type { Check, Finding } from "../types.js";

// Two different problems, both about size. GitHub refuses files near 100 MB,
// which stops the deploy outright. A large model file is allowed, but a free
// service only has 512 MB of memory, so loading it can kill the process.

const MODEL_FILE = /\.(pkl|h5|pt|pth|onnx|joblib|pb|safetensors)$/i;
const MODEL_WARN_BYTES = 50 * 1024 * 1024;

const megabytes = (bytes: number) => Math.round(bytes / (1024 * 1024));

export const largeFiles: Check = {
  id: "large-files",
  run(context) {
    const findings: Finding[] = [];
    const byLargest = [...context.scan.files].sort((a, b) => b.size - a.size);

    for (const file of byLargest) {
      if (findings.length >= LIMITS.findingsPerCheck) break;

      if (file.size > LIMITS.pushFileBytes) {
        findings.push({
          checkId: "large-files",
          severity: "blocker",
          title: `${file.path} is ${megabytes(file.size)} MB, which is too large to deploy`,
          file: file.path,
          evidence: `${megabytes(file.size)} MB, over the ${megabytes(LIMITS.pushFileBytes)} MB limit.`,
          fix: "Remove the file from the project and download it at startup instead, or store it outside the repository.",
          autoFixable: false,
          plainExplanation:
            "Deploying copies your project into a Git repository first, and Git refuses files this large. The upload fails before anything is built.",
        });
        continue;
      }

      if (MODEL_FILE.test(file.path) && file.size > MODEL_WARN_BYTES) {
        findings.push({
          checkId: "large-files",
          severity: "warning",
          title: `${file.path} is a ${megabytes(file.size)} MB model file`,
          file: file.path,
          evidence: `${megabytes(file.size)} MB model file.`,
          fix: "Check it still loads inside 512 MB of memory, or load it from object storage at startup.",
          autoFixable: false,
          plainExplanation:
            "A free hosted service has about 512 MB of memory. Loading a model this size can use most of it, and the service is stopped when it runs out, which looks like a crash with no error.",
        });
      }
    }

    return findings;
  },
};
