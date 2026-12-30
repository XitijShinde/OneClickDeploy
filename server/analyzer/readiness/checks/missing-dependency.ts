import { LIMITS } from "../../config.js";
import { NODE_BUILTINS, dirOfFile, packageChain } from "../context.js";
import type { Check, Finding } from "../types.js";

// The host runs a clean install from package.json. A package that is only in
// your local node_modules is simply not there, so the build fails.

// Prefixes that never come from node_modules.
const NOT_A_PACKAGE = ["virtual:", "\0", "data:", "http:", "https:", "~", "#"];

// "@scope/name/sub/path" -> "@scope/name", "name/sub" -> "name".
function packageNameOf(source: string): string | null {
  const parts = source.split("/");
  const name = source.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return name && !name.startsWith(".") ? name : null;
}

export const missingDependency: Check = {
  id: "missing-dependency",
  appliesTo: (context) => context.packages.length > 0,
  run(context) {
    const findings: Finding[] = [];
    const reported = new Set<string>();

    for (const file of context.files) {
      for (const reference of file.imports) {
        if (findings.length >= LIMITS.findingsPerCheck) return findings;

        const source = reference.source;
        if (reference.typeOnly) continue; // Disappears at build time.
        if (source.startsWith(".") || source.startsWith("/")) continue;
        if (NOT_A_PACKAGE.some((prefix) => source.startsWith(prefix))) continue;
        if (NODE_BUILTINS.has(source) || NODE_BUILTINS.has(packageNameOf(source) ?? "")) continue;
        if (context.aliasPrefixes.some((prefix) => source === prefix || source.startsWith(prefix))) continue;

        const name = packageNameOf(source);
        if (!name) continue;

        // Nearest package.json first, then every one above it, because a
        // workspace root can install for its packages.
        const chain = packageChain(context, dirOfFile(file.path));
        if (chain.length === 0) continue; // No package.json to compare against.
        if (chain.some((info) => info.dependencies.has(name))) continue;

        const key = `${chain[0].dir}|${name}`;
        if (reported.has(key)) continue;
        reported.add(key);

        const where = chain[0].dir === "." ? "package.json" : `${chain[0].dir}/package.json`;
        findings.push({
          checkId: "missing-dependency",
          severity: "blocker",
          title: `"${name}" is imported but missing from ${where}`,
          file: file.path,
          line: reference.line,
          evidence: `import ... from "${source}"`,
          fix: `Run npm install ${name} in ${chain[0].dir === "." ? "the project root" : chain[0].dir}, or remove the import.`,
          autoFixable: false,
          plainExplanation:
            "It works for you because the package sits in your node_modules folder. The host never sees that folder: it installs only what package.json lists.",
        });
      }
    }

    return findings;
  },
};
