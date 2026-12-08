import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileDeploymentStore } from "./store.js";
import { FileEncryptedTokenStore } from "./tokenStore.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocd-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("FileDeploymentStore", () => {
  it("persists deployments and updates across store instances", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "deploy", "deployments.json");

    const store1 = new FileDeploymentStore(file);
    store1.save({
      id: "dpl_1",
      userId: "usr_1",
      teamId: "team_1",
      projectId: "proj_1",
      projectName: "my-app-abc",
      status: "queued",
      url: null,
      error: null,
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    store1.update("dpl_1", { status: "ready", url: "https://my-app.vercel.app" });

    // Simulate server restart with a fresh instance reading from disk.
    const store2 = new FileDeploymentStore(file);
    expect(store2.get("dpl_1")).toMatchObject({
      id: "dpl_1",
      status: "ready",
      url: "https://my-app.vercel.app",
      teamId: "team_1",
    });
    expect(store2.listByUser("usr_1")).toHaveLength(1);
    expect(store2.listByUser("usr_other")).toHaveLength(0);
  });
});

describe("FileEncryptedTokenStore", () => {
  it("persists AES-256-GCM encrypted tokens across restarts and never writes plaintext", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "deploy", "tokens.json");
    const key = crypto.randomBytes(32);

    const store1 = new FileEncryptedTokenStore(file, key);
    store1.set("icfg_1", {
      accessToken: "vcp_super_secret_access",
      installationId: "icfg_1",
      teamId: "team_1",
      expiresAt: null,
    });

    const onDisk = fs.readFileSync(file, "utf8");
    expect(onDisk).not.toContain("vcp_super_secret_access");

    const store2 = new FileEncryptedTokenStore(file, key);
    expect(store2.get("icfg_1")).toEqual({
      accessToken: "vcp_super_secret_access",
      installationId: "icfg_1",
      teamId: "team_1",
      expiresAt: null,
    });

    store2.delete("icfg_1");
    const store3 = new FileEncryptedTokenStore(file, key);
    expect(store3.get("icfg_1")).toBeUndefined();
  });
});
