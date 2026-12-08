import fs from "node:fs";
import path from "node:path";
import type { DeploymentStatus } from "./vercel.js";

export type DeploymentRecord = {
  id: string;
  userId?: string;
  teamId?: string;
  projectId: string;
  projectName: string;
  status: DeploymentStatus;
  url: string | null;
  error: string | null;
  createdAt: string;
};

export interface DeploymentStore {
  save(record: DeploymentRecord): void | Promise<void>;
  get(id: string): DeploymentRecord | undefined | Promise<DeploymentRecord | undefined>;
  update(
    id: string,
    patch: Partial<Pick<DeploymentRecord, "status" | "url" | "error">>,
  ): DeploymentRecord | undefined | Promise<DeploymentRecord | undefined>;
  listByUser(userId: string): DeploymentRecord[] | Promise<DeploymentRecord[]>;
}

export class InMemoryDeploymentStore implements DeploymentStore {
  protected readonly records = new Map<string, DeploymentRecord>();

  save(record: DeploymentRecord): void {
    this.records.set(record.id, { ...record });
  }

  get(id: string): DeploymentRecord | undefined {
    const found = this.records.get(id);
    return found ? { ...found } : undefined;
  }

  update(
    id: string,
    patch: Partial<Pick<DeploymentRecord, "status" | "url" | "error">>,
  ): DeploymentRecord | undefined {
    const existing = this.records.get(id);
    if (!existing) return undefined;
    const updated: DeploymentRecord = { ...existing, ...patch };
    this.records.set(id, updated);
    return { ...updated };
  }

  listByUser(userId: string): DeploymentRecord[] {
    const items: DeploymentRecord[] = [];
    for (const record of this.records.values()) {
      if (record.userId === userId) {
        items.push({ ...record });
      }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

/**
 * JSON-file-backed deployment store that persists deployment history across restarts.
 */
export class FileDeploymentStore extends InMemoryDeploymentStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as DeploymentRecord[];
      if (Array.isArray(raw)) {
        for (const record of raw) {
          if (record?.id) this.records.set(record.id, record);
        }
      }
    } catch {
      // Ignore corrupt/empty file and start with empty map.
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  override save(record: DeploymentRecord): void {
    super.save(record);
    this.persist();
  }

  override update(
    id: string,
    patch: Partial<Pick<DeploymentRecord, "status" | "url" | "error">>,
  ): DeploymentRecord | undefined {
    const updated = super.update(id, patch);
    if (updated) this.persist();
    return updated;
  }
}
