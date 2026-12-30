import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../analyzer/config.js";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import {
  DeploymentSchema,
  type DeployEvent,
  type DeploySummary,
  type Deployment,
  type Diagnosis,
  type FriendlyStage,
  type LogLine,
} from "../../shared/plan.js";

// A deployment takes minutes, so the request that starts it can't wait for it.
// The record is the thing both halves agree on: the route writes it, the
// stream reads it, and the cleanup command uses it to delete what we created.

export type DeploymentStore = {
  create(projectId: string, projectName: string, userId?: string): Deployment;
  get(id: string): Deployment | null;
  addEvent(id: string, event: DeployEvent): void;
  addLogs(id: string, lines: LogLine[]): void;
  addStage(id: string, stage: FriendlyStage): void;
  addDiagnosis(id: string, diagnosis: Diagnosis): void;
  addSummary(id: string, summary: DeploySummary): void;
  setPersistence(id: string, update: { historySaved: boolean; persistenceWarning?: string }): void;
  finish(id: string, update: Pick<Deployment, "status" | "services"> & { error?: Deployment["error"]; historySaved?: boolean; persistenceWarning?: string }): void;
  all(): Deployment[];
  hasActiveForUser?(userId: string): boolean;
  deleteByUserId?(userId: string): { deleted: number; errors: string[] };
};

const MAX_EVENTS = 60;

export function createDeploymentStore(
  dataDir: string,
  coordinator: UserDeletionCoordinator = deletionCoordinator,
): DeploymentStore {
  const dir = path.join(dataDir, "deployments");
  fs.mkdirSync(dir, { recursive: true });

  // Kept in memory so the stream is cheap, and on disk so a restart or the
  // cleanup command can still find what was created.
  const live = new Map<string, Deployment>();

  const fileFor = (id: string) => path.join(dir, `${id}.json`);

  const blocked = (userId: string | undefined) =>
    Boolean(userId && coordinator.isUserDeleted(userId));

  const save = (record: Deployment) => {
    if (blocked(record.userId)) return;
    live.set(record.id, record);
    const file = fileFor(record.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  const load = (id: string): Deployment | null => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const file = fileFor(id);
    if (!fs.existsSync(file)) return null;
    const parsed = DeploymentSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : null;
  };

  return {
    create(projectId, projectName, userId) {
      if (blocked(userId)) {
        throw new Error("Cannot create a deployment record for a deleted account.");
      }
      const record: Deployment = {
        id: crypto.randomUUID(),
        projectId,
        projectName: projectName.slice(0, 100),
        ...(userId ? { userId } : {}),
        status: "running",
        events: [],
        services: [],
        startedAt: new Date().toISOString(),
      };
      save(record);
      return record;
    },

    get(id) {
      return live.get(id) ?? load(id);
    },

    addEvent(id, event) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({ ...record, events: [...record.events, event].slice(-MAX_EVENTS) });
    },

    addLogs(id, lines) {
      const record = live.get(id) ?? load(id);
      if (!record || lines.length === 0) return;
      // Old lines are cut from the front; logsDropped lets the stream keep count.
      const all = [...(record.logs ?? []), ...lines];
      const cut = Math.max(0, all.length - LIMITS.logLinesPerDeployment);
      save({ ...record, logs: all.slice(cut), logsDropped: (record.logsDropped ?? 0) + cut });
    },

    addStage(id, stage) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({ ...record, stages: [...(record.stages ?? []), stage].slice(-60) });
    },

    addDiagnosis(id, diagnosis) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({ ...record, diagnoses: [...(record.diagnoses ?? []), diagnosis].slice(-5) });
    },

    addSummary(id, summary) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({ ...record, summaries: [...(record.summaries ?? []), summary].slice(-5) });
    },

    setPersistence(id, update) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({
        ...record,
        historySaved: update.historySaved,
        ...(update.persistenceWarning ? { persistenceWarning: update.persistenceWarning } : { persistenceWarning: undefined }),
      });
    },

    finish(id, update) {
      const record = live.get(id) ?? load(id);
      if (!record) return;
      save({ ...record, ...update, finishedAt: new Date().toISOString() });
    },

    all() {
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => load(name.replace(/\.json$/, "")))
        .filter((record): record is Deployment => record !== null);
    },

    hasActiveForUser(userId) {
      if (!userId) return false;
      for (const record of live.values()) {
        if (record.userId === userId && record.status === "running") return true;
      }
      if (!fs.existsSync(dir)) return false;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const record = load(name.replace(/\.json$/, ""));
        if (record?.userId === userId && record.status === "running") return true;
      }
      return false;
    },

    deleteByUserId(userId) {
      if (!userId) return { deleted: 0, errors: [] };
      const errors: string[] = [];
      let deleted = 0;

      for (const [id, record] of live.entries()) {
        if (record.userId === userId) live.delete(id);
      }

      if (!fs.existsSync(dir)) return { deleted, errors };
      let names: string[];
      try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
      } catch (err) {
        return {
          deleted,
          errors: [err instanceof Error ? err.message.slice(0, 180) : "Could not list deployment records."],
        };
      }

      for (const name of names) {
        const id = name.replace(/\.json$/, "");
        let record: Deployment | null = null;
        try {
          record = load(id);
        } catch {
          continue;
        }
        if (record?.userId !== userId) continue;
        live.delete(id);
        try {
          fs.rmSync(fileFor(id), { force: true });
          deleted += 1;
        } catch (err) {
          errors.push(err instanceof Error ? err.message.slice(0, 180) : "Could not remove deployment record.");
        }
      }
      return { deleted, errors };
    },
  };
}
