import { unlink } from "node:fs/promises";
import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { getPiPath, isMissingFileError, isRecord, readJson, writeJson } from "../utils.js";
import type { Store, StoreRecord } from "./types.js";

interface Legacy {
  agent: string;
  pid: string;
  usage?: { input?: number; output?: number; cost?: { total?: number } };
}

function isStored(value: unknown): value is StoreRecord {
  if (!isRecord(value)) return false;
  const named = typeof value.name === "string" && value.name !== "";
  return named && (value.by === "agent" || value.by === "user");
}

function isLegacy(value: unknown): value is Legacy {
  if (!isRecord(value) || "by" in value || "name" in value) return false;
  return typeof value.agent === "string" && typeof value.pid === "string";
}

function read(id: string, value: unknown): StoreRecord | undefined {
  if (isStored(value)) return value;
  if (!isLegacy(value)) return;
  const { agent, pid, usage } = value;
  return {
    agent,
    pid,
    by: "user",
    name: id,
    usage: { input: usage?.input ?? 0, output: usage?.output ?? 0, cost: usage?.cost?.total ?? 0 },
  };
}

export function createStore(cwd: string): Store {
  const storePath = getPiPath("subsessions", cwd);
  const dir = getPiPath("subsessionsDir", cwd);
  const load = () => readJson<Record<string, unknown>>(storePath, {});

  const store: Store = {
    async find(id) {
      return read(id, (await load())[id]);
    },
    async list() {
      const records = new Map<string, StoreRecord>();
      for (const [id, value] of Object.entries(await load())) {
        const found = read(id, value);
        if (found) records.set(id, found);
      }
      return records;
    },
    async named(pid) {
      const names = new Map<string, { id: string; agent: string }>();
      for (const [id, found] of await store.list()) {
        if (found.pid !== pid || found.by !== "agent") continue;
        names.set(found.name, { id, agent: found.agent });
      }
      return names;
    },
    async save(id, record) {
      await withFileMutationQueue(storePath, async () => {
        const records = await load();
        records[id] = record;
        await writeJson(storePath, records);
      });
    },
    async remove(...ids) {
      await withFileMutationQueue(storePath, async () => {
        const records = await load();
        const sessions = await SessionManager.list(cwd, dir);
        for (const session of sessions) {
          if (!ids.includes(session.id)) continue;
          await unlink(session.path).catch((error) => {
            if (!isMissingFileError(error)) throw error;
          });
        }
        for (const id of ids) delete records[id];
        await writeJson(storePath, records);
      });
    },
    async file(id) {
      const sessions = await SessionManager.list(cwd, dir);
      const session = sessions.find((item) => item.id === id);
      if (session) return { path: session.path, dir };
    },
  };
  return store;
}
