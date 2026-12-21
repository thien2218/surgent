import { createStore } from "../subagents/store.js";

export async function cleanupSubsessions(cwd: string, pids: Set<string>): Promise<void> {
  const store = createStore(cwd);
  const orphans = [...(await store.list())].flatMap(([id, record]) =>
    pids.has(record.pid) ? [] : [id],
  );
  if (orphans.length > 0) await store.remove(...orphans);
}
