import type { Check, Finding } from "../types.js";

// "node --env-file=config.env server" reads settings from a file that is kept
// out of the project on purpose, because it holds secrets. Node exits at once
// when the file isn't there, so on a host this start command never works.

export const envFile: Check = {
  id: "env-file",
  appliesTo: (context) => context.packages.some((info) => /--env-file[=\s]/.test(info.scripts.start ?? "")),
  run(context) {
    return context.evidence.apps.flatMap((app): Finding[] => {
      if (!app.missingEnvFile) return [];
      const { name, script, handled } = app.missingEnvFile;
      const file = app.dir === "." ? "package.json" : `${app.dir}/package.json`;
      const line = (context.files.find((source) => source.path === file)?.lines.findIndex((text) => text.includes("--env-file")) ?? -1) + 1;
      return [
        {
          checkId: "env-file",
          severity: handled ? "warning" : "blocker",
          title: `The start script needs ${name}, which isn't in the upload`,
          file,
          ...(line > 0 ? { line } : {}),
          evidence: `"start": "${script}"`.slice(0, 300),
          fix: handled
            ? `Nothing to change for this deploy: we start it with "${app.startCommand}". Type the values from ${name} in Env variables.`
            : `Change the start script to one without --env-file=${name}, and set its values as environment variables.`,
          autoFixable: false,
          plainExplanation: `Node stops with "${name}: not found" when that file is missing. It should stay out of your project, because it holds secrets. On a host, the same values are typed in as environment variables instead.`,
        },
      ];
    });
  },
};
