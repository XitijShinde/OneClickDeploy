import type { Check } from "../types.js";
import { browserAiKey } from "./browser-ai-key.js";
import { buildScript } from "./build-script.js";
import { corsLocalhost } from "./cors-localhost.js";
import { databaseFile } from "./database-file.js";
import { envFile } from "./env-file.js";
import { envVars } from "./env-vars.js";
import { frontendApiUrl } from "./frontend-api-url.js";
import { gradioPort } from "./gradio-port.js";
import { hardcodedSecret } from "./hardcoded-secret.js";
import { hardcodedLocalhost } from "./hardcoded-localhost.js";
import { hardcodedPort } from "./hardcoded-port.js";
import { heavyMl } from "./heavy-ml.js";
import { importCase } from "./import-case.js";
import { largeFiles } from "./large-files.js";
import { localStorageCheck } from "./local-storage.js";
import { machinePaths } from "./machine-paths.js";
import { missingDependency } from "./missing-dependency.js";
import { missingProdServer } from "./missing-prod-server.js";
import { pythonApp, pythonImports, pythonModelFiles, pythonModelVersion, pythonRequirements } from "./python-project.js";
import { spaRefresh404 } from "./spa-refresh-404.js";
import { vectorStoreDisk } from "./vector-store-disk.js";

// The registry. Adding a check means writing one file and adding one line here.
export const CHECKS: Check[] = [
  hardcodedLocalhost,
  importCase,
  missingDependency,
  buildScript,
  envVars,
  spaRefresh404,
  machinePaths,
  // Added for Render, where the backend is deployed as a long-running server.
  hardcodedPort,
  missingProdServer,
  corsLocalhost,
  localStorageCheck,
  largeFiles,
  frontendApiUrl,
  // Added for AI and machine learning projects.
  hardcodedSecret,
  browserAiKey,
  heavyMl,
  vectorStoreDisk,
  gradioPort,
  // Added for projects that ship their own database.
  databaseFile,
  // Added for Python web apps, which have no package.json to check.
  pythonRequirements,
  pythonImports,
  pythonApp,
  pythonModelFiles,
  pythonModelVersion,
  // Added for start scripts that read a private settings file.
  envFile,
];

export {
  browserAiKey,
  buildScript,
  corsLocalhost,
  databaseFile,
  envFile,
  envVars,
  frontendApiUrl,
  gradioPort,
  hardcodedLocalhost,
  hardcodedPort,
  hardcodedSecret,
  heavyMl,
  importCase,
  largeFiles,
  localStorageCheck,
  machinePaths,
  missingDependency,
  missingProdServer,
  spaRefresh404,
  vectorStoreDisk,
};
