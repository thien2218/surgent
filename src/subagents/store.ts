import { unlink } from "node:fs/promises";
import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { getPiPath, isRecord, readJson, writeJson } from "../utils.js";
import type { Store, StoreRecord } from "./types.js";

function isStored(value: unknown): value is StoreRecord {
  if (!isRecord(value)) return false;
  const named = typeof value.name === "string" && value.name !== "";
  return named && (value.by === "agent" || value.by === "user");
}

export function createStore(cwd: string): Store {
  const storePath = getPiPath("subsessions", cwd);
  const dir = getPiPath("subsessionsDir", cwd);
  const load = () => readJson<Record<string, unknown>>(storePath, {});

  const store: Store = {
    async find(id) {
      const found = (await load())[id];
      return isStored(found) ? found : undefined;
    },
    async named(pid) {
      const names = new Map<string, { id: string; agent: string }>();
      for (const [id, found] of Object.entries(await load())) {
        if (!isStored(found) || found.pid !== pid || found.by !== "agent") continue;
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
    async remove(id) {
      await withFileMutationQueue(storePath, async () => {
        const records = await load();
        delete records[id];
        await writeJson(storePath, records);

        const file = await store.file(id);
        if (file) await unlink(file.path);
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
