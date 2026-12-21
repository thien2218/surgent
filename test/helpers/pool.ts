import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import type { PromptQueue } from "../../src/prompt.js";
import type { AppState } from "../../src/state.js";
import { createPool } from "../../src/subagents/pool.js";
import type { Activity, Host, OpenRequest, PoolEvent, RunResult, Store, StoreRecord } from "../../src/subagents/types.js";

export function fakeSubsession(id: string) {
  const listeners = new Set<() => void>();
  const runs: Array<{ input: string; finish(result?: Partial<RunResult>): void }> = [];
  const view: Activity = { state: "running", startedAt: 1_000, entries: [], cost: 0 };
  const subsession = {
    id,
    runs,
    view,
    run: vi.fn((input: string) => new Promise<RunResult>((resolve) => {
      view.entries = [{ kind: "task", text: input }];
      for (const listener of listeners) listener();
      runs.push({
        input,
        finish: (result = {}) => resolve({ outcome: "done", output: "", usage: { input: 0, output: 0, cost: 0 }, ...result }),
      });
    })),
    steer: vi.fn(async (_message: string) => {}),
    interrupt: vi.fn((_message: string) => {}),
    abort: vi.fn(async () => { runs.at(-1)?.finish({ outcome: "aborted" }); }),
    activity: () => ({ ...view, entries: [...view.entries] }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose: vi.fn(async () => {}),
    change(update: Partial<Activity> = {}) {
      Object.assign(view, update);
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size,
  };
  return subsession;
}

export function memoryStore() {
  const records = new Map<string, StoreRecord>();
  const store = {
    find: vi.fn(async (id: string) => records.get(id)),
    named: vi.fn(async (pid: string) => new Map([...records].flatMap(([id, record]) =>
      record.pid === pid && record.by === "agent" ? [[record.name, { id, agent: record.agent }] as const] : []))),
    save: vi.fn(async (id: string, record: StoreRecord) => { records.set(id, record); }),
    list: vi.fn(async () => new Map(records)),
    remove: vi.fn(async (...ids: string[]) => { for (const id of ids) records.delete(id); }),
    file: vi.fn(async () => undefined),
  } satisfies Store;
  return { store, records };
}

export function poolSetup() {
  const { store, records } = memoryStore();
  const opened: ReturnType<typeof fakeSubsession>[] = [];
  let created = 0;
  const host = {
    ctx: { sessionManager: { getSessionId: () => "parent" } } as unknown as ExtensionContext,
    state: {} as AppState,
  } satisfies Host;
  const prompts = { show: vi.fn(), dispose: vi.fn() } as unknown as PromptQueue;
  const open = vi.fn(async (request: OpenRequest, target: Store) => {
    created += 1;
    const id = request.id ?? `session-${created}`;
    const subsession = fakeSubsession(id);
    opened.push(subsession);
    if (!request.id) {
      await target.save(id, {
        agent: request.agent, pid: "parent", by: "agent", name: request.name ?? "",
        usage: { input: 0, output: 0, cost: 0 },
      });
    }
    return subsession;
  });
  const pool = createPool({ store, prompts, open, profiles: async () => new Set(["scout", "worker"]) });
  const events: PoolEvent[] = [];
  pool.subscribe((event) => { events.push(event); });
  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  return { pool, store, records, opened, host, prompts, open, events, settle };
}
