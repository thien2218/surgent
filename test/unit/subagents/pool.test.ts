import { describe, expect, it } from "vitest";
import { Rejection, validate, type Facts } from "../../../src/subagents/pool.js";
import type { Task } from "../../../src/subagents/types.js";
import { poolSetup } from "../../helpers/pool.js";

function task(name: string, agent = "worker"): Task {
  return { name, agent, task: `Do ${name}` };
}

function resume(name: string): Task {
  return { name, task: `Continue ${name}` };
}

async function problems(pending: Promise<void>): Promise<string[]> {
  const error = await pending.then(() => undefined, (reason: unknown) => reason);
  if (!(error instanceof Rejection)) throw new Error("Expected a rejection");
  return error.problems;
}

describe("call validation", () => {
  const facts: Facts = {
    profiles: new Set(["scout", "worker"]),
    stored: new Set(["old_task", "busy_task"]),
    active: new Set(["busy_task"]),
  };

  it("accepts new names with a valid agent and existing names without one", () => {
    expect(validate([task("new_task", "scout"), resume("old_task"), task("other_task")], facts)).toEqual([]);
  });

  it("rejects an empty list", () => {
    expect(validate([], facts)).toEqual(["tasks: must not be empty"]);
  });

  it.each(["a", "a1", "123", "one_two_three_four_five_six"])("accepts the name %j", (name) => {
    expect(validate([task(name)], facts)).toEqual([]);
  });

  it.each([
    "", "Bad", "has space", "kebab-case", "_lead", "trail_", "double__under", "one_two_three_four_five_six_seven",
  ])("rejects the name %j", (name) => {
    expect(validate([task(name)], facts)).toEqual(["tasks[0].name: must be snake_case with at most 6 words"]);
  });

  it("rejects a name that appears twice, pointing at its first use", () => {
    expect(validate([task("one"), task("two"), task("one"), task("one")], facts)).toEqual([
      "tasks[2].name: duplicate of tasks[0].name",
      "tasks[3].name: duplicate of tasks[0].name",
    ]);
  });

  it.each([undefined, ""])("rejects a new name with the agent %j", (agent) => {
    expect(validate([{ name: "new_task", agent, task: "Task" }], facts)).toEqual([
      "tasks[0].agent: missing agent for new task",
    ]);
  });

  it("rejects a new name with an agent that is not a valid profile", () => {
    expect(validate([task("new_task", "missing")], facts)).toEqual(["tasks[0].agent: unknown agent"]);
  });

  it("rejects an existing name that is given an agent", () => {
    expect(validate([task("old_task", "worker")], facts)).toEqual([
      "tasks[0].agent: must be omitted when resuming",
    ]);
  });

  it("rejects an existing name that is active", () => {
    expect(validate([resume("busy_task")], facts)).toEqual(["tasks[0].name: task already running"]);
  });

  it("returns every problem in task order", () => {
    expect(validate([task("Bad Name"), resume("new_task"), task("busy_task"), task("fine", "missing")], facts)).toEqual([
      "tasks[0].name: must be snake_case with at most 6 words",
      "tasks[1].agent: missing agent for new task",
      "tasks[2].name: task already running",
      "tasks[2].agent: must be omitted when resuming",
      "tasks[3].agent: unknown agent",
    ]);
  });
});

describe("pool start", () => {
  it("opens one subsession per task and runs each with its task", async () => {
    const { pool, host, prompts, open, opened, store, events } = poolSetup();
    await pool.start([task("first", "scout"), task("second")], host);

    expect(open).toHaveBeenNthCalledWith(1, { ...host, agent: "scout", name: "first", prompts }, store);
    expect(open).toHaveBeenNthCalledWith(2, { ...host, agent: "worker", name: "second", prompts }, store);
    expect(opened.map((subsession) => subsession.run.mock.calls)).toEqual([[["Do first"]], [["Do second"]]]);
    expect(pool.list()).toEqual([
      { name: "first", agent: "scout", state: "running", startedAt: 1_000, entries: [{ kind: "task", text: "Do first" }], cost: 0, context: undefined },
      { name: "second", agent: "worker", state: "running", startedAt: 1_000, entries: [{ kind: "task", text: "Do second" }], cost: 0, context: undefined },
    ]);
    expect(events).toEqual([{ type: "change" }, { type: "change" }]);
  });

  it("rejects a call with every problem and starts nothing", async () => {
    const { pool, host, open } = poolSetup();
    expect(await problems(pool.start([task("Bad Name"), task("good", "missing")], host))).toEqual([
      "tasks[0].name: must be snake_case with at most 6 words",
      "tasks[1].agent: unknown agent",
    ]);
    expect(open).not.toHaveBeenCalled();
    expect(pool.list()).toEqual([]);
  });

  it("starts any number of subagents", async () => {
    const { pool, host } = poolSetup();
    const names = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
    await pool.start(names.map((name) => task(name)), host);
    await pool.start([task("nine")], host);
    expect(pool.list().map((subagent) => subagent.name)).toEqual([...names, "nine"]);
  });

  it("serializes calls so two of them cannot both start the same new name", async () => {
    const { pool, host, open } = poolSetup();
    const gate = Promise.withResolvers<void>();
    const original = open.getMockImplementation()!;
    open.mockImplementation(async (request, store) => {
      await gate.promise;
      return original(request, store);
    });

    const first = pool.start([task("one")], host);
    const second = pool.start([task("one")], host);
    gate.resolve();

    await expect(first).resolves.toBeUndefined();
    expect(await problems(second)).toEqual([
      "tasks[0].name: task already running",
      "tasks[0].agent: must be omitted when resuming",
    ]);
    expect(open).toHaveBeenCalledOnce();
  });

  it("disposes the opened sessions and removes the new ones when a session cannot be opened", async () => {
    const { pool, host, open, opened, records, store } = poolSetup();
    await pool.start([task("old")], host);
    opened[0]!.runs[0]!.finish();
    const original = open.getMockImplementation()!;
    open.mockImplementation(async (request, target) => {
      if (request.name === "broken") throw new Error("Unknown model");
      return original(request, target);
    });

    expect(await problems(pool.start([resume("old"), task("broken"), task("fresh")], host))).toEqual([
      "tasks[1]: Unknown model",
    ]);

    expect(opened.slice(1).map((subsession) => subsession.dispose.mock.calls.length)).toEqual([1, 1]);
    expect(opened.slice(1).map((subsession) => subsession.run.mock.calls.length)).toEqual([0, 0]);
    expect(store.remove).toHaveBeenCalledExactlyOnceWith(opened[2]!.id);
    expect([...records.values()].map((record) => record.name)).toEqual(["old"]);
    expect(pool.list()).toEqual([]);
  });
});

describe("pool run end", () => {
  it("makes the subagent idle, disposes its session, and delivers the group when all members are idle", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first", "scout"), task("second")], host);
    events.length = 0;

    opened[1]!.runs[0]!.finish({ output: "Second answer", usage: { input: 3, output: 4, cost: 0.5 } });
    await settle();
    const second = { name: "second", agent: "worker", outcome: "done", output: "Second answer", usage: { input: 3, output: 4, cost: 0.5 } };
    expect(events).toEqual([{ type: "idle", member: second }]);
    expect(pool.list().map((subagent) => subagent.name)).toEqual(["first"]);
    expect(opened[1]!.dispose).toHaveBeenCalledOnce();
    expect(opened[1]!.listenerCount()).toBe(0);

    opened[0]!.runs[0]!.finish({ outcome: "error", output: "provider failed" });
    await settle();
    const first = { name: "first", agent: "scout", outcome: "error", output: "provider failed", usage: { input: 0, output: 0, cost: 0 } };
    expect(events.slice(1)).toEqual([{ type: "idle", member: first }, { type: "group", members: [first, second] }]);
    expect(pool.list()).toEqual([]);
  });

  it("reports a run that rejects as an error", async () => {
    const { pool, host, open, events, settle } = poolSetup();
    const original = open.getMockImplementation()!;
    open.mockImplementationOnce(async (request, store) => {
      const subsession = await original(request, store);
      subsession.run.mockRejectedValueOnce(new Error("unexpected"));
      return subsession;
    });
    await pool.start([task("first")], host);
    await settle();
    expect(events.at(-1)).toMatchObject({ type: "group", members: [{ outcome: "error", output: "unexpected" }] });
  });

  it("resumes an existing name with its stored session and agent in a new group", async () => {
    const { pool, host, prompts, open, opened, store, events, settle } = poolSetup();
    await pool.start([task("first", "scout")], host);
    expect(await problems(pool.start([resume("first")], host))).toEqual(["tasks[0].name: task already running"]);
    opened[0]!.runs[0]!.finish({ output: "First answer" });
    await settle();

    await pool.start([resume("first"), task("second")], host);
    expect(open).toHaveBeenNthCalledWith(2, { ...host, agent: "scout", id: opened[0]!.id, prompts }, store);
    expect(pool.list().map((subagent) => [subagent.name, subagent.agent])).toEqual([["first", "scout"], ["second", "worker"]]);
    opened[1]!.runs[0]!.finish({ output: "Continued answer" });
    opened[2]!.runs[0]!.finish({ output: "Second answer" });
    await settle();

    const groups = events.flatMap((event) => (event.type === "group" ? [event.members.map((member) => member.output)] : []));
    expect(groups).toEqual([["First answer"], ["Continued answer", "Second answer"]]);
  });

  it("waits for a session that is still closing before it reopens it", async () => {
    const { pool, host, opened, settle } = poolSetup();
    await pool.start([task("first")], host);
    const closed = Promise.withResolvers<void>();
    opened[0]!.dispose.mockReturnValueOnce(closed.promise);
    opened[0]!.runs[0]!.finish();
    await settle();

    const resumed = pool.start([resume("first")], host);
    await settle();
    expect(opened).toHaveLength(1);
    closed.resolve();
    await resumed;
    expect(opened).toHaveLength(2);
  });
});

describe("pool commands", () => {
  it("passes a steering message to the subsession", async () => {
    const { pool, host, opened } = poolSetup();
    await pool.start([task("first")], host);
    await pool.steer("first", "Also check the middleware");
    expect(opened[0]!.steer).toHaveBeenCalledExactlyOnceWith("Also check the middleware");
  });

  it("keeps the user's steers of a run for its result and none from the main agent or a refused steer", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first"), task("second")], host);
    await pool.steer("first", "From the main agent");
    await pool.steer("first", "Also check the middleware", "user");
    opened[0]!.steer.mockRejectedValueOnce(new Error("Subsession is not running"));
    await expect(pool.steer("first", "Refused", "user")).rejects.toThrow();
    await pool.steer("first", "Skip the fixtures", "user");
    opened[0]!.runs[0]!.finish();
    opened[1]!.runs[0]!.finish();
    await settle();
    const group = events.find((event) => event.type === "group");
    expect(group?.members.map((item) => item.steers)).toEqual([["Also check the middleware", "Skip the fixtures"], undefined]);
  });

  it("rejects a steering message for a subagent that is not active or no longer running", async () => {
    const { pool, host, opened } = poolSetup();
    await expect(pool.steer("missing", "Message")).rejects.toThrow();
    await pool.start([task("first")], host);
    opened[0]!.steer.mockRejectedValueOnce(new Error("Subsession is not running"));
    await expect(pool.steer("first", "Message")).rejects.toThrow("Subsession is not running");
  });

  it("passes an interrupt to the subsession and keeps the subagent active in its group", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first")], host);
    events.length = 0;

    pool.interrupt("first", "Run only the auth tests");
    await settle();

    expect(opened[0]!.interrupt).toHaveBeenCalledExactlyOnceWith("Run only the auth tests");
    expect(opened[0]!.abort).not.toHaveBeenCalled();
    expect(opened[0]!.run).toHaveBeenCalledOnce();
    expect(events).toEqual([]);
    expect(pool.list().map((subagent) => subagent.name)).toEqual(["first"]);
  });

  it("rejects an interrupt for a subagent that is not active or no longer running", async () => {
    const { pool, host, opened } = poolSetup();
    expect(() => pool.interrupt("missing", "Message")).toThrow();
    await pool.start([task("first")], host);
    opened[0]!.interrupt.mockImplementationOnce(() => { throw new Error("Subsession is not running"); });
    expect(() => pool.interrupt("first", "Message")).toThrow("Subsession is not running");
  });

  it.each(["agent", "user", "interrupt"] as const)("records %s as the cause of a stop", async (cause) => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first")], host);
    pool.stop("first", cause);
    await settle();
    expect(opened[0]!.abort).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({ type: "group", members: [{ outcome: "aborted", stopCause: cause }] });
    expect(pool.list()).toEqual([]);
  });

  it("stops every active subagent and keeps the first cause of each", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first"), task("second")], host);
    opened[0]!.abort.mockImplementationOnce(async () => {});
    pool.stop("first", "agent");
    pool.stop("missing", "user");
    pool.stopAll("interrupt");
    await settle();
    expect(events.at(-1)).toMatchObject({ type: "group", members: [{ name: "first", stopCause: "agent" }, { name: "second", stopCause: "interrupt" }] });
  });

  it("leaves out the stop cause of a run that was not aborted", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first")], host);
    opened[0]!.abort.mockImplementationOnce(async () => {});
    pool.stop("first", "user");
    opened[0]!.runs[0]!.finish({ outcome: "error", output: "failed first" });
    await settle();
    const group = events.at(-1);
    expect(group).toMatchObject({ type: "group", members: [{ outcome: "error" }] });
    expect(group?.type === "group" && "stopCause" in group.members[0]!).toBe(false);
  });

  it("forgets the cause of a stop that an interrupt replaced", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first"), task("second")], host);
    for (const subsession of opened) subsession.abort.mockImplementationOnce(async () => {});

    pool.stop("first", "user");
    pool.interrupt("first", "Continue differently");
    pool.stop("first", "agent");
    pool.stop("second", "user");
    opened[1]!.interrupt.mockImplementationOnce(() => { throw new Error("Subsession is not running"); });
    expect(() => pool.interrupt("second", "Too late")).toThrow();
    opened[1]!.runs[0]!.finish({ outcome: "aborted" });
    await settle();

    expect(events.at(-1)).toMatchObject({ type: "group", members: [
      { name: "first", outcome: "aborted", stopCause: "agent" },
      { name: "second", outcome: "aborted", stopCause: "user" },
    ] });
  });
});

describe("pool views", () => {
  it("lists active subagents in the order their runs started and moves a resumed one to the bottom", async () => {
    const { pool, host, opened, settle } = poolSetup();
    await pool.start([task("zeta"), task("alpha")], host);
    await pool.start([task("middle")], host);
    expect(pool.list().map((subagent) => subagent.name)).toEqual(["zeta", "alpha", "middle"]);

    opened[0]!.runs[0]!.finish();
    await settle();
    await pool.start([resume("zeta")], host);
    expect(pool.list().map((subagent) => subagent.name)).toEqual(["alpha", "middle", "zeta"]);
  });

  it("forwards every change of a subsession as a change event and lists its activity", async () => {
    const { pool, host, opened, events } = poolSetup();
    await pool.start([task("first")], host);
    events.length = 0;
    opened[0]!.change({ cost: 0.5 });
    opened[0]!.change({ state: "waiting" });
    expect(events).toEqual([{ type: "change" }, { type: "change" }]);
    expect(pool.list()[0]).toMatchObject({ cost: 0.5, state: "waiting" });
  });

  it("lists every subagent of the main session by name with its state", async () => {
    const { pool, host, opened, store, settle } = poolSetup();
    expect(await pool.roster(host)).toEqual([]);
    await pool.start([task("zeta"), task("alpha", "scout"), task("middle")], host);
    await store.save("plan", { agent: "planner", pid: "parent", by: "user", name: "untitled_20261214093015", usage: { input: 0, output: 0, cost: 0 } });
    await store.save("foreign", { agent: "worker", pid: "other", by: "agent", name: "beta", usage: { input: 0, output: 0, cost: 0 } });
    opened[0]!.change({ state: "waiting" });
    opened[2]!.runs[0]!.finish();
    await settle();

    expect(await pool.roster(host)).toEqual([
      { name: "alpha", agent: "scout", state: "running" },
      { name: "middle", agent: "worker", state: "idle" },
      { name: "zeta", agent: "worker", state: "waiting" },
    ]);
  });

  it("stops reporting to a listener that unsubscribed", async () => {
    const { pool, host } = poolSetup();
    const seen: string[] = [];
    const unsubscribe = pool.subscribe((event) => { seen.push(event.type); });
    unsubscribe();
    await pool.start([task("first")], host);
    expect(seen).toEqual([]);
  });
});

describe("pool disposal", () => {
  it("disposes the sessions of active subagents and delivers nothing", async () => {
    const { pool, host, opened, events, settle } = poolSetup();
    await pool.start([task("first"), task("second")], host);
    events.length = 0;

    await pool.dispose();
    for (const subsession of opened) subsession.runs[0]!.finish({ outcome: "aborted" });
    await settle();

    expect(opened.map((subsession) => subsession.dispose.mock.calls.length)).toEqual([1, 1]);
    expect(events).toEqual([]);
    expect(pool.list()).toEqual([]);
  });

  it("disposes sessions that a call was still opening and rejects that call", async () => {
    const { pool, host, open, opened } = poolSetup();
    const gate = Promise.withResolvers<void>();
    const original = open.getMockImplementation()!;
    open.mockImplementation(async (request, store) => {
      await gate.promise;
      return original(request, store);
    });
    const pending = pool.start([task("first")], host);
    const rejected = problems(pending);
    const disposed = pool.dispose();
    gate.resolve();
    await disposed;

    expect(await rejected).toEqual(["Subagents are unavailable"]);
    expect(opened[0]!.dispose).toHaveBeenCalledOnce();
    expect(opened[0]!.run).not.toHaveBeenCalled();
  });
});
