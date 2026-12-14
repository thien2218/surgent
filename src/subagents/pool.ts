import type { PromptQueue } from "../prompt.js";
import type {
  Host,
  Member,
  OpenRequest,
  Pool,
  PoolEvent,
  RunResult,
  StopCause,
  Store,
  Subsession,
  Task,
} from "./types.js";

const NAME_PATTERN = /^[a-z0-9]+(_[a-z0-9]+){0,5}$/;

export interface PoolOptions {
  store: Store;
  prompts: PromptQueue;
  open(request: OpenRequest, store: Store): Promise<Subsession>;
  profiles(): Promise<Set<string>>;
}

export interface Facts {
  profiles: Set<string>;
  stored: Set<string>;
  active: Set<string>;
}

export class Rejection extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
    this.name = "Rejection";
  }
}

interface Slot {
  name: string;
  agent: string;
  subsession: Subsession;
  group: Map<string, Member | undefined>;
  detach(): void;
  cause?: StopCause;
}

type Change = { started: string } | { ended: RunResult };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkName(tasks: Task[], index: number, facts: Facts): string | undefined {
  const name = tasks[index]!.name;
  if (!NAME_PATTERN.test(name)) return "must be snake_case with at most 6 words";

  const first = tasks.findIndex((task) => task.name === name);
  if (first < index) return `duplicate of tasks[${first}].name`;
  if (facts.active.has(name)) return "task already running";
}

function checkAgent(task: Task, facts: Facts): string | undefined {
  if (facts.stored.has(task.name)) {
    return task.agent === undefined ? undefined : "must be omitted when resuming";
  }
  if (!task.agent) return "missing agent for new task";
  if (!facts.profiles.has(task.agent)) return "unknown agent";
}

export function validate(tasks: Task[], facts: Facts): string[] {
  if (tasks.length === 0) return ["tasks: must not be empty"];

  const problems: string[] = [];
  tasks.forEach((task, index) => {
    const name = checkName(tasks, index, facts);
    if (name) problems.push(`tasks[${index}].name: ${name}`);
    const agent = checkAgent(task, facts);
    if (agent) problems.push(`tasks[${index}].agent: ${agent}`);
  });
  return problems;
}

export function createPool(options: PoolOptions): Pool {
  const { store, prompts } = options;
  const slots = new Map<string, Slot>();
  const listeners = new Set<(event: PoolEvent) => void>();
  const closing = new Set<Promise<void>>();
  const running = new Set<Promise<void>>();
  let starts: Promise<void> = Promise.resolve();
  let touched = false;
  let disposed = false;

  const emit = (event: PoolEvent) => {
    if (disposed) return;
    for (const listener of listeners) listener(event);
  };

  const close = (slot: Slot) => {
    slot.detach();
    const closed = slot.subsession
      .dispose()
      .catch(() => undefined)
      .then(() => {
        closing.delete(closed);
      });
    closing.add(closed);
  };

  const find = (name: string): Slot => {
    const slot = slots.get(name);
    if (!slot) throw new Error(`Subagent is not active: ${name}`);
    return slot;
  };

  const transition = (slot: Slot, change: Change) => {
    if (disposed) return;
    if ("started" in change) {
      slots.set(slot.name, slot);
      touched = true;
      slot.detach = slot.subsession.subscribe(() => emit({ type: "change" }));

      const failed = (error: unknown): RunResult => ({
        outcome: "error",
        output: describeError(error),
        usage: { input: 0, output: 0, cost: 0 },
      });
      const ended = slot.subsession
        .run(change.started)
        .catch(failed)
        .then((result) => {
          running.delete(ended);
          transition(slot, { ended: result });
        });
      running.add(ended);
      return;
    }

    const { outcome, output, usage } = change.ended;
    slots.delete(slot.name);
    const member: Member = { name: slot.name, agent: slot.agent, outcome, output, usage };
    if (outcome === "aborted" && slot.cause) member.stopCause = slot.cause;
    slot.group.set(slot.name, member);
    close(slot);
    emit({ type: "idle", member });

    const members = [...slot.group.values()];
    if (members.every((item): item is Member => item !== undefined)) {
      emit({ type: "group", members });
    }
  };

  const begin = async (tasks: Task[], host: Host) => {
    await Promise.all(closing);
    const pid = host.ctx.sessionManager.getSessionId();
    const [profiles, stored] = await Promise.all([options.profiles(), store.named(pid)]);
    const problems = validate(tasks, {
      profiles,
      stored: new Set(stored.keys()),
      active: new Set(slots.keys()),
    });
    if (problems.length > 0) throw new Rejection(problems);

    const opened = await Promise.allSettled(
      tasks.map((task) => {
        const existing = stored.get(task.name);
        const target = existing
          ? { agent: existing.agent, id: existing.id }
          : { agent: task.agent ?? "", name: task.name };
        return options.open({ ctx: host.ctx, state: host.state, ...target, prompts }, store);
      }),
    );
    const failures = opened.flatMap((item, index) =>
      item.status === "rejected" ? [`tasks[${index}]: ${describeError(item.reason)}`] : [],
    );
    if (disposed) failures.push("Subagents are unavailable");

    const subsessions: Subsession[] = [];
    for (const [index, item] of opened.entries()) {
      if (item.status !== "fulfilled") continue;
      subsessions.push(item.value);
      if (failures.length === 0) continue;
      await item.value.dispose().catch(() => undefined);
      if (!stored.has(tasks[index]!.name)) await store.remove(item.value.id).catch(() => undefined);
    }
    if (failures.length > 0) throw new Rejection(failures);

    const group = new Map<string, Member | undefined>(tasks.map((task) => [task.name, undefined]));
    tasks.forEach((task, index) => {
      const slot: Slot = {
        name: task.name,
        agent: stored.get(task.name)?.agent ?? task.agent ?? "",
        subsession: subsessions[index]!,
        group,
        detach() {},
      };
      transition(slot, { started: task.task });
    });
  };

  const pool: Pool = {
    list() {
      return [...slots.values()].map((slot) => ({
        name: slot.name,
        agent: slot.agent,
        ...slot.subsession.activity(),
      }));
    },
    async roster(host) {
      const stored = await store.named(host.ctx.sessionManager.getSessionId());
      return [...stored]
        .map(([name, { agent }]) => ({
          name,
          agent,
          state: slots.get(name)?.subsession.activity().state ?? ("idle" as const),
        }))
        .sort((left, right) => (left.name < right.name ? -1 : 1));
    },
    start(tasks, host) {
      const started = starts.then(() => begin(tasks, host));
      starts = started.catch(() => undefined);
      return started;
    },
    async steer(name, message) {
      await find(name).subsession.steer(message);
    },
    interrupt(name, message) {
      const slot = find(name);
      slot.subsession.interrupt(message);
      slot.cause = undefined;
    },
    stop(name, cause) {
      const slot = slots.get(name);
      if (!slot) return;
      slot.cause ??= cause;
      void slot.subsession.abort();
    },
    stopAll(cause) {
      for (const name of [...slots.keys()]) pool.stop(name, cause);
    },
    takeActivity() {
      const taken = touched;
      touched = slots.size > 0;
      return taken;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async dispose() {
      disposed = true;
      listeners.clear();
      for (const slot of slots.values()) {
        void slot.subsession.abort();
        close(slot);
      }
      slots.clear();
      await starts;
      await Promise.all([...running, ...closing]);
    },
  };
  return pool;
}
