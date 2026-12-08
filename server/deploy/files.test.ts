import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProjectFiles } from "./files.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-files-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("readProjectFiles", () => {
  it("reads files relative to rootDirectory and base64-encodes contents", () => {
    const src = makeTempDir();
    fs.mkdirSync(path.join(src, "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(src, "README.md"), "root readme");
    fs.writeFileSync(path.join(src, "web", "index.html"), "<h1>Hi</h1>");
    fs.writeFileSync(path.join(src, "web", "src", "main.js"), "console.log(1);");

    const files = readProjectFiles(src, "web");
    expect(files.map((f) => f.file)).toEqual(["index.html", "src/main.js"]);
    expect(Buffer.from(files[0].data, "base64").toString("utf8")).toBe("<h1>Hi</h1>");
    expect(Buffer.from(files[1].data, "base64").toString("utf8")).toBe("console.log(1);");
  });

  it("skips node_modules, .git, and secret files while keeping .env.example", () => {
    const src = makeTempDir();
    fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(src, ".git"), { recursive: true });
    fs.writeFileSync(path.join(src, "index.html"), "ok");
    fs.writeFileSync(path.join(src, ".env.example"), "API_URL=");
    fs.writeFileSync(path.join(src, ".env"), "SECRET=123");
    fs.writeFileSync(path.join(src, ".env.local"), "SECRET=456");
    fs.writeFileSync(path.join(src, "private.pem"), "KEY");
    fs.writeFileSync(path.join(src, "credentials.json"), "{}");
    fs.writeFileSync(path.join(src, "node_modules", "pkg", "index.js"), "ignored");
    fs.writeFileSync(path.join(src, ".git", "config"), "ignored");

    const files = readProjectFiles(src, ".");
    expect(files.map((f) => f.file)).toEqual([".env.example", "index.html"]);
  });

  it("blocks path traversal", () => {
    const src = makeTempDir();
    fs.writeFileSync(path.join(src, "index.html"), "ok");

    expect(() => readProjectFiles(src, "../")).toThrow(/traversal/i);
    expect(() => readProjectFiles(src, "/etc")).toThrow(/absolute/i);
  });

  // Windows only lets an administrator create a file symlink.
  it.skipIf(process.platform === "win32")("skips symlinks", () => {
    const src = makeTempDir();
    const outside = makeTempDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "top secret");
    fs.writeFileSync(path.join(src, "index.html"), "ok");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(src, "leak.txt"));

    const files = readProjectFiles(src, ".");
    expect(files.map((f) => f.file)).toEqual(["index.html"]);
  });
});
