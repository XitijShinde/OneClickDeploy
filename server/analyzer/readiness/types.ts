import type { Finding, Service } from "../../../shared/plan.js";
import type { Evidence } from "../evidence.js";
import type { ScanResult } from "../scan.js";

// Finding comes from shared/plan.ts, so the Zod schema and this code can't drift apart.
export type { Finding };

export type Severity = Finding["severity"];

// One import or require found in a file.
export type ImportRef = {
  source: string; // What was imported, exactly as written.
  line: number;
  typeOnly: boolean; // TypeScript "import type", which disappears at build time.
};

// One place the code reads an environment variable.
export type EnvRef = {
  name: string;
  file: string;
  line: number;
  kind: "import.meta" | "process.env" | "python";
};

export type SourceFile = {
  path: string;
  lines: string[];
  appDir: string; // The app folder this file belongs to, or "." .
  role: "frontend" | "backend" | null;
  imports: ImportRef[]; // Empty for files we don't parse, such as JSON.
};

export type PackageInfo = {
  dir: string;
  scripts: Record<string, string>;
  dependencies: Set<string>; // Every kind of dependency, merged.
};

// Built once per analysis and handed to every check.
export type ReadinessContext = {
  scan: ScanResult;
  evidence: Evidence;
  files: SourceFile[];
  packages: PackageInfo[]; // Deepest folder first, so the nearest one wins.
  aliasPrefixes: string[]; // Import prefixes from tsconfig paths or vite aliases.
  envExample: Set<string> | null; // null means the project has no .env.example.
  envRefs: EnvRef[];
  services: Service[]; // What the plan will deploy. Empty when it isn't known.
  realPathByLowercase: Map<string, string>; // For case-sensitivity checks.
};

export type Check = {
  id: string;
  // False when the project has nothing for this check to look at. It is then
  // shown as "not applicable" and never counted as passed. Left out: always applies.
  appliesTo?(context: ReadinessContext): boolean;
  run(context: ReadinessContext): Finding[];
};
