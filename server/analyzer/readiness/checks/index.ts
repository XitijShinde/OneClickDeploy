import type { Check } from "../types.js";
import { buildScript } from "./build-script.js";
import { corsLocalhost } from "./cors-localhost.js";
import { envVars } from "./env-vars.js";
import { frontendApiUrl } from "./frontend-api-url.js";
import { hardcodedLocalhost } from "./hardcoded-localhost.js";
import { hardcodedPort } from "./hardcoded-port.js";
import { importCase } from "./import-case.js";
import { largeFiles } from "./large-files.js";
import { localStorageCheck } from "./local-storage.js";
import { machinePaths } from "./machine-paths.js";
import { missingDependency } from "./missing-dependency.js";
import { missingProdServer } from "./missing-prod-server.js";
import { spaRefresh404 } from "./spa-refresh-404.js";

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
];

export {
  buildScript,
  corsLocalhost,
  envVars,
  frontendApiUrl,
  hardcodedLocalhost,
  hardcodedPort,
  importCase,
  largeFiles,
  localStorageCheck,
  machinePaths,
  missingDependency,
  missingProdServer,
  spaRefresh404,
};
