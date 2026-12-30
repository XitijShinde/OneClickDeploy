import path from "node:path";
import { LIMITS } from "../../config.js";
import {
  inspectModel,
  isInstalled,
  modelFiles,
  packagesIn,
  pythonFiles,
  reachableFiles,
  readRequirements,
  suggestRequirements,
  versionBelow,
} from "../../python.js";
import { readCapped } from "../../scan.js";
import type { Check, Finding, ReadinessContext } from "../types.js";

// What a Python web app needs before a host can install and start it. The host
// begins with an empty computer: it installs what requirements.txt lists, then
// imports one file.

const pythonApps = (context: ReadinessContext) => context.evidence.apps.filter((app) => app.type === "python-backend");
const hasPython = (context: ReadinessContext) => pythonApps(context).length > 0;
const inDir = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const serverOf = (startCommand: string | null) => startCommand?.match(/^(gunicorn|uvicorn)\b/)?.[1] ?? null;

export const pythonRequirements: Check = {
  id: "python-requirements",
  appliesTo: hasPython,
  run(context) {
    return pythonApps(context)
      .filter((app) => !readRequirements(context.scan, app.dir))
      .map((app): Finding => {
        const file = inDir(app.dir, "requirements.txt");
        const server = serverOf(app.startCommand) ?? (app.framework === "Django" ? "gunicorn" : null);
        return {
          checkId: "python-requirements",
          severity: "blocker",
          title: "requirements.txt is missing",
          ...(app.entryFile ? { file: app.entryFile } : {}),
          fix: `Add the suggested ${file} to your project, then zip it and upload it again.`,
          autoFixable: false,
          plainExplanation: `Your computer already has these packages, but the host starts with none. It installs only what requirements.txt lists.${server ? ` ${server} is on the list because the app's own server is only for development.` : ""} We built the suggestion from the imports in your .py files, so check it first.`,
          suggestedFile: { path: file, content: suggestRequirements(context.scan, app.dir, app.framework, server).slice(0, 4000) },
        };
      });
  },
};

export const pythonImports: Check = {
  id: "python-imports",
  appliesTo: (context) => pythonApps(context).some((app) => app.entryFile && readRequirements(context.scan, app.dir)),
  run(context) {
    const findings: Finding[] = [];
    for (const app of pythonApps(context)) {
      const requirements = readRequirements(context.scan, app.dir);
      // With "-r other.txt" or a link inside, we can't see the full list.
      if (!requirements?.complete || !app.entryFile) continue;

      for (const item of packagesIn(context.scan, app.dir, reachableFiles(context.scan, app.dir, app.entryFile))) {
        if (findings.length >= LIMITS.findingsPerCheck) return findings;
        // An import inside a function or a "try" may never run, so it's left alone.
        if (!item.atTop || isInstalled(requirements, item)) continue;
        findings.push({
          checkId: "python-imports",
          severity: item.known ? "blocker" : "warning",
          title: `"${item.module}" is imported but missing from requirements.txt`,
          file: item.file,
          line: item.line,
          fix: `Add ${item.pip} to ${requirements.file}.`,
          autoFixable: false,
          plainExplanation: item.known
            ? "It works for you because the package is installed on your computer. The host installs only what requirements.txt lists, so the app stops at this import."
            : "We don't recognise this package, so check whether another one in requirements.txt installs it. If not, the app stops at this import.",
        });
      }
    }
    return findings;
  },
};

export const pythonApp: Check = {
  id: "python-app",
  appliesTo: hasPython,
  run(context) {
    return pythonApps(context)
      // The AI may have found another way to start it, such as "python app.py".
      .filter((app) => !app.startCommand && !context.services.some((service) => service.role === "backend" && service.rootDirectory === app.dir && service.startCommand))
      .map((app) => ({
        checkId: "python-app",
        severity: "blocker" as const,
        title: `We couldn't find the ${app.framework} app to start`,
        ...(context.scan.byPath.has(inDir(app.dir, "app.py")) ? { file: inDir(app.dir, "app.py") } : {}),
        fix:
          app.framework === "Django"
            ? "Include the project folder that holds wsgi.py in the zip."
            : `Create the app at the top level of app.py or main.py, for example: app = ${app.framework === "FastAPI" ? "FastAPI()" : "Flask(__name__)"}.`,
        autoFixable: false,
        plainExplanation: "The host doesn't run your file the way you do. It imports one file and looks for the app inside it, so the app has to be a variable at the top level, not inside a function.",
      }));
  },
};

const MODEL_NAME = /['"]([^'"\n]*?([\w.-]+\.(?:pkl|pickle|joblib|sav|h5|keras|pt|pth|onnx)))['"]/gi;
const LOADS = /\bload(?:_model)?\s*\(|\bopen\s*\(|InferenceSession\s*\(/;
const WRITES = /\bdump\s*\(|\.save\s*\(|['"][wa]b\+?['"]/;

export const pythonModelFiles: Check = {
  id: "python-model-files",
  appliesTo: (context) => hasPython(context) && (context.scan.files.some((file) => /\.(pkl|pickle|joblib|sav|h5|keras|pt|pth|onnx)$/i.test(file.path)) || missingModels(context).length > 0),
  run: missingModels,
};

function missingModels(context: ReadinessContext): Finding[] {
  const uploaded = new Set(context.scan.files.map((file) => path.posix.basename(file.path)));
  const findings: Finding[] = [];
  for (const app of pythonApps(context)) {
    if (!app.entryFile) continue;
    const lines = reachableFiles(context.scan, app.dir, app.entryFile).flatMap((file) =>
      readCapped(context.scan.root, file, LIMITS.readinessFileBytes).split(/\r?\n/).map((text, index) => ({ file, text, line: index + 1 })),
    );
    // A model the app makes for itself doesn't have to be in the zip.
    const written = new Set(lines.filter(({ text }) => WRITES.test(text)).flatMap(({ text }) => [...text.matchAll(MODEL_NAME)].map((match) => match[2])));

    for (const { file, text, line } of lines) {
      if (/^\s*#/.test(text) || !LOADS.test(text) || WRITES.test(text)) continue;
      for (const [, , name] of text.matchAll(MODEL_NAME)) {
        if (uploaded.has(name) || written.has(name) || findings.some((finding) => finding.title.includes(name)) || findings.length >= LIMITS.findingsPerCheck) continue;
        findings.push({
          checkId: "python-model-files",
          severity: /^\s/.test(text) ? "warning" : "blocker",
          title: `${name} is loaded but isn't in the zip`,
          file,
          line,
          evidence: text.trim().slice(0, 200),
          fix: `Add ${name} to the project, at the path the code opens, and upload it again.`,
          autoFixable: false,
          plainExplanation: "The code opens this file, but the host only has what was in the zip. Trained models are easy to leave out, because they're made by running a script and often listed in .gitignore.",
        });
      }
    }
  }
  return findings;
}

export const pythonModelVersion: Check = {
  id: "python-model-version",
  appliesTo: (context) => pythonApps(context).some((app) => modelFiles(context.scan, app.dir).length > 0),
  run(context) {
    const findings: Finding[] = [];
    for (const app of pythonApps(context)) {
      const requirements = readRequirements(context.scan, app.dir);
      const pinned = requirements?.names.get("scikit-learn") ?? null;
      const sources = pythonFiles(context.scan, app.dir).map((file) => ({ file, text: readCapped(context.scan.root, file, LIMITS.readinessFileBytes) }));

      for (const file of modelFiles(context.scan, app.dir)) {
        const name = path.posix.basename(file);
        if (findings.length >= LIMITS.findingsPerCheck || !sources.some(({ text }) => text.includes(name))) continue;
        const model = inspectModel(context.scan, file);
        if (!model.sklearn) continue;
        const trainer = sources.find(({ text }) => text.split(/\r?\n/).some((line) => line.includes(name) && WRITES.test(line)))?.file;
        const again = trainer ? `Run ${trainer} again` : "Train and save the model again";

        if (model.removedModule && !(pinned && versionBelow(pinned, "0.24"))) {
          findings.push({
            checkId: "python-model-version",
            severity: "blocker",
            title: `${name} was saved by an old scikit-learn and won't open`,
            file,
            evidence: `Inside ${name}: ${model.removedModule}`,
            fix: `${again} with the scikit-learn version in requirements.txt, then upload the new ${name}.`,
            autoFixable: false,
            plainExplanation: `The saved model asks for ${model.removedModule}, which scikit-learn removed in version 0.24. A newer version stops with "No module named '${model.removedModule}'" as soon as the app loads it.`,
          });
          continue;
        }

        const minor = (version: string) => version.split(".").slice(0, 2).join(".");
        const differs = model.savedWith && pinned && minor(model.savedWith) !== minor(pinned);
        if (pinned && !differs) continue;
        findings.push({
          checkId: "python-model-version",
          severity: "warning",
          title: differs ? `${name} was saved with scikit-learn ${model.savedWith}, not ${pinned}` : `${name} may not open in a newer scikit-learn`,
          file,
          fix: model.savedWith ? `Put scikit-learn==${model.savedWith} in requirements.txt, or save the model again.` : "Put the scikit-learn version you trained with in requirements.txt, such as scikit-learn==1.7.2.",
          autoFixable: false,
          plainExplanation: "A saved model only opens reliably in the scikit-learn version that saved it. With no matching version in requirements.txt, the host may install a different one, and the model can fail or give wrong answers.",
        });
      }
    }
    return findings;
  },
};
