import { makeZip } from "./zip";

// The three "Try one" projects come from test-projects/ in this repository.
// Vite bundles each one as a separate file, loaded only when its chip is clicked.

type Loader = Record<string, () => Promise<unknown>>;

const SOURCES: Record<string, { label: string; files: Loader; root: string }> = {
  flask: {
    label: "Flask app",
    root: "backend-flask",
    files: import.meta.glob("../../../test-projects/backend-flask/**/*", { query: "?raw", import: "default" }),
  },
  fullstack: {
    label: "React + Express",
    root: "fullstack-express",
    files: import.meta.glob("../../../test-projects/fullstack-express/**/*", { query: "?raw", import: "default" }),
  },
  broken: {
    label: "A broken one",
    root: "broken-localhost",
    files: import.meta.glob("../../../test-projects/broken-localhost/**/*", { query: "?raw", import: "default" }),
  },
};

export const SAMPLES = Object.entries(SOURCES).map(([id, sample]) => ({ id, label: sample.label }));

export async function loadSample(id: string): Promise<File> {
  const sample = SOURCES[id];
  const files = await Promise.all(
    Object.entries(sample.files).map(async ([path, load]) => ({
      path: path.slice(path.indexOf(`/${sample.root}/`) + sample.root.length + 2),
      text: String(await load()),
    })),
  );
  return new File([makeZip(files)], `${sample.root}.zip`, { type: "application/zip" });
}
