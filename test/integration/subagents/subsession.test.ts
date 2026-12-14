import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openSubsession } from "../../../src/subagents/subsession.js";
import type { Activity } from "../../../src/subagents/types.js";
import { fauxSessions, holdResponse, priceResponses, subagentsSetup, userTexts } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

async function prepare() {
  const fixture = await subagentsSetup();
  const created = await fauxSessions(fixture.runtime);
  priceResponses(created, 0.25);
  return { ...fixture, created, storePath: join(fixture.cwd, ".pi", "subsessions.json") };
}

async function setup(options: { name?: string } = { name: "test_task" }) {
  const fixture = await prepare();
  fixture.request.name = options.name;
  const child = await openSubsession(fixture.request, fixture.store);
  onTestFinished(() => child.dispose());
  const views: Activity[] = [];
  child.subscribe(() => { views.push(child.activity()); });
  return { ...fixture, child, views, session: fixture.created.sessions[0]! };
}

describe("subsession runs", () => {
  it("returns the final text and the usage of a finished run and saves the record", async () => {
    const { child, faux, store } = await setup();
    faux.setResponses([fauxAssistantMessage("# Plan: Finished work")]);

    const result = await child.run("Task");

    expect(result).toMatchObject({ outcome: "done", output: "# Plan: Finished work" });
    expect(result.usage.output).toBeGreaterThan(0);
    expect(result.usage.cost).toBe(0.25);
    expect(await store.find(child.id)).toEqual({
      agent: "worker", pid: "parent-session", by: "agent", name: "test_task", usage: result.usage,
    });
  });

  it("shows the accumulated cost and the context usage at the start of a run and after each model response", async () => {
    const { child, faux, views, cwd } = await setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: join(cwd, ".pi", "agents", "worker.md") }), { stopReason: "toolUse" }),
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
    ]);

    const first = await child.run("First");
    const middle = child.activity();
    const second = await child.run("Second");

    expect(first.usage.cost).toBe(0.5);
    expect(second.usage.cost).toBe(0.25);
    expect([...new Set(views.map((view) => view.cost))]).toEqual([0, 0.25, 0.5, 0.75]);
    expect(views[0]).toMatchObject({ cost: 0, context: { contextWindow: 10_000 } });
    expect(views.find((view) => view.entries[0]?.kind === "task" && view.entries[0].text === "Second")!.cost).toBe(0.5);
    expect(middle.context!.percent).toBeGreaterThan(0);
    expect(child.activity().context!.percent).toBeGreaterThan(middle.context!.percent!);
  });

  it("lists the task and the tool calls with their status as they start and end", async () => {
    const { child, faux, views, cwd } = await setup();
    const path = join(cwd, ".pi", "agents", "worker.md");
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("read", { path }, { id: "found" }),
        fauxToolCall("read", { path: join(cwd, "missing.txt") }, { id: "missing" }),
        fauxToolCall("read", {}, { id: "pathless" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Read the files"),
    ]);

    const result = await child.run("Task");

    expect(result).toMatchObject({ outcome: "done", output: "Read the files" });
    const call = { kind: "call", name: "read", startedAt: expect.any(Number) };
    expect(child.activity()).toMatchObject({ state: "running", entries: [
      { kind: "task", text: "Task" },
      { ...call, id: "found", summary: path, status: "done" },
      { ...call, id: "missing", summary: join(cwd, "missing.txt"), status: "error" },
      { ...call, id: "pathless", summary: "", status: "error" },
    ] });
    expect(views[0]!.entries).toEqual([{ kind: "task", text: "Task" }]);
    const running = views.flatMap((view) => view.entries.flatMap((entry) =>
      entry.kind === "call" && entry.status === "running" ? [entry.id] : []));
    expect(new Set(running)).toEqual(new Set(["found", "missing", "pathless"]));
  });

  it("starts every run with a new start time and only its task", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    onTestFinished(() => { vi.useRealTimers(); });
    const { child, faux, cwd } = await setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: join(cwd, "missing.txt") }), { stopReason: "toolUse" }),
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
    ]);

    await child.run("First");
    expect(child.activity()).toMatchObject({ startedAt: 1_000, entries: [{ kind: "task" }, { kind: "call" }] });
    vi.setSystemTime(5_000);
    await child.run("Second");

    expect(child.activity()).toMatchObject({ startedAt: 5_000, entries: [{ kind: "task", text: "Second" }] });
    expect(child.activity().entries).toHaveLength(1);
  });

  it("stops notifying a listener that unsubscribed", async () => {
    const { child, faux, views } = await setup();
    let later = 0;
    const unsubscribe = child.subscribe(() => { later += 1; });
    faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
    await child.run("First");
    unsubscribe();
    await child.run("Second");
    expect(later).toBe(2);
    expect(views).toHaveLength(4);
  });

  it("reports a provider failure as an error with the error text", async () => {
    const { child, faux, store } = await setup();
    faux.setResponses([fauxAssistantMessage("partial answer", { stopReason: "error", errorMessage: "provider failed" })]);
    const result = await child.run("Task");
    expect(result).toMatchObject({ outcome: "error", output: "provider failed" });
    expect(await store.find(child.id)).toMatchObject({ usage: result.usage });
  });

  it.each([new Error("session failed"), "session failed"])("reports thrown session failure %s as an error", async (failure) => {
    const { child, session } = await setup();
    vi.spyOn(session, "prompt").mockRejectedValueOnce(failure);
    expect(await child.run("Task")).toEqual({ outcome: "error", output: "session failed", usage: { input: 0, output: 0, cost: 0 } });
  });

  it("runs again after a failed run", async () => {
    const { child, faux } = await setup();
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
      fauxAssistantMessage("recovered answer"),
    ]);
    expect((await child.run("First")).outcome).toBe("error");
    expect(await child.run("Second")).toMatchObject({ outcome: "done", output: "recovered answer" });
  });

  it("refuses a run while another one is in progress", async () => {
    const { child, faux } = await setup();
    const held = holdResponse();
    faux.setResponses([held.response]);
    const first = child.run("First");
    await held.started;
    expect(await child.run("Second")).toEqual({
      outcome: "error", output: "Subsession is already running", usage: { input: 0, output: 0, cost: 0 },
    });
    await child.abort();
    expect((await first).outcome).toBe("aborted");
  });
});

describe("subsession abort", () => {
  it("ends the pending run as aborted and runs again afterwards", async () => {
    const { child, faux } = await setup();
    const held = holdResponse();
    let seen: string[] = [];
    faux.setResponses([held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);

    const first = child.run("First");
    await held.started;
    await child.abort();

    expect((await first).outcome).toBe("aborted");
    expect(await child.run("Second")).toMatchObject({ outcome: "done", output: "second answer" });
    expect(seen).toEqual(["First", "Second"]);
  });

  it("aborts a run that has not reached the model yet", async () => {
    const { child, faux } = await setup();
    faux.setResponses([fauxAssistantMessage("unwanted answer")]);
    const pending = child.run("Task");
    await child.abort();
    expect(await pending).toMatchObject({ outcome: "aborted", output: "" });
    expect(faux.state.callCount).toBe(0);
  });

  it("drops a steering message that the aborted run did not receive", async () => {
    const { child, faux } = await setup();
    const held = holdResponse();
    let seen: string[] = [];
    faux.setResponses([held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);

    const first = child.run("First");
    await held.started;
    await child.steer("Stale message");
    await child.abort();
    await first;
    await child.run("Second");

    expect(seen).toEqual(["First", "Second"]);
  });

  it("does nothing when no run is in progress", async () => {
    const { child, faux } = await setup();
    await child.abort();
    faux.setResponses([fauxAssistantMessage("answer")]);
    expect(await child.run("Task")).toMatchObject({ outcome: "done", output: "answer" });
  });
});

describe("subsession steering", () => {
  it("delivers a steering message before the next model call of the run", async () => {
    const { child, faux } = await setup();
    let seen: string[] = [];
    faux.setResponses([
      async () => {
        await child.steer("Also check the middleware");
        return fauxAssistantMessage("first answer");
      },
      (context) => {
        seen = userTexts(context);
        return fauxAssistantMessage("final answer");
      },
    ]);

    const result = await child.run("Task");

    expect(seen).toEqual(["Task", "Also check the middleware"]);
    expect(result).toMatchObject({ outcome: "done", output: "final answer" });
    expect(child.activity().entries).toEqual([
      { kind: "task", text: "Task" },
      { kind: "steer", text: "Also check the middleware" },
    ]);
  });

  it("delivers a steering message that arrives while the run is settling", async () => {
    const { child, faux, session } = await setup();
    let seen: string[] = [];
    let steered = false;
    const emit = session.extensionRunner.emit.bind(session.extensionRunner);
    vi.spyOn(session.extensionRunner, "emit").mockImplementation(async (event) => {
      if (event.type === "agent_settled" && !steered) {
        steered = true;
        await child.steer("Late message");
      }
      return emit(event);
    });
    faux.setResponses([fauxAssistantMessage("first answer"), (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("final answer");
    }]);

    const result = await child.run("Task");

    expect(seen).toEqual(["Task", "Late message"]);
    expect(result).toMatchObject({ outcome: "done", output: "final answer" });
  });

  it("rejects a steering message that arrives after the run ended and keeps it out of the next run", async () => {
    const { child, faux, session } = await setup();
    const held = holdResponse();
    const gate = Promise.withResolvers<void>();
    let seen: string[] = [];
    const steer = session.steer.bind(session);
    vi.spyOn(session, "steer").mockImplementation(async (...args) => {
      await gate.promise;
      return steer(...args);
    });
    faux.setResponses([held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);

    const first = child.run("First");
    await held.started;
    const late = child.steer("Late message");
    await child.abort();
    await first;
    gate.resolve();

    await expect(late).rejects.toThrow("Subsession is not running");
    expect(child.activity().entries).toEqual([{ kind: "task", text: "First" }]);
    await child.run("Second");
    expect(seen).toEqual(["First", "Second"]);
  });

  it("rejects a steering message when no run is in progress", async () => {
    const { child, faux } = await setup();
    await expect(child.steer("Too early")).rejects.toThrow("Subsession is not running");
    faux.setResponses([fauxAssistantMessage("answer")]);
    await child.run("Task");
    await expect(child.steer("Too late")).rejects.toThrow("Subsession is not running");
  });
});

describe("subsession interrupt", () => {
  it("aborts the current response and continues the same run with the message", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    onTestFinished(() => { vi.useRealTimers(); });
    const { child, faux } = await setup();
    const held = holdResponse();
    let seen: string[] = [];
    faux.setResponses([held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("Auth tests pass");
    }]);

    const pending = child.run("First");
    await held.started;
    vi.setSystemTime(5_000);
    child.interrupt("Run only the auth tests");
    const result = await pending;

    expect(result).toMatchObject({ outcome: "done", output: "Auth tests pass" });
    expect(result.usage.cost).toBe(0.5);
    expect(seen).toEqual(["First", "Run only the auth tests"]);
    expect(child.activity()).toMatchObject({ startedAt: 1_000, entries: [
      { kind: "task", text: "First" },
      { kind: "steer", text: "Run only the auth tests" },
    ] });
  });

  it("sends the message even when the current prompt ends before the abort arrives", async () => {
    const { child, faux, session } = await setup();
    vi.spyOn(session, "abort").mockResolvedValue(undefined);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let seen: string[] = [];
    faux.setResponses([async () => {
      reached.resolve();
      await gate.promise;
      return fauxAssistantMessage("first answer");
    }, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);

    const pending = child.run("First");
    await reached.promise;
    child.interrupt("Continue differently");
    gate.resolve();

    expect(await pending).toMatchObject({ outcome: "done", output: "second answer" });
    expect(seen).toEqual(["First", "Continue differently"]);
  });

  it("interrupts a run that has not reached the model yet", async () => {
    const { child, faux } = await setup();
    let seen: string[] = [];
    faux.setResponses([(context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("answer");
    }]);

    const pending = child.run("Task");
    child.interrupt("Other task");

    expect(await pending).toMatchObject({ outcome: "done", output: "answer" });
    expect(seen.at(-1)).toBe("Other task");
    expect(faux.state.callCount).toBe(1);
  });

  it("drops the message when the run is aborted after the interrupt", async () => {
    const { child, faux } = await setup();
    const held = holdResponse();
    let seen: string[] = [];
    faux.setResponses([held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);

    const first = child.run("First");
    await held.started;
    child.interrupt("Continue differently");
    await child.abort();

    expect((await first).outcome).toBe("aborted");
    await child.run("Second");
    expect(seen).toEqual(["First", "Second"]);
  });

  it("continues a run whose abort is replaced by an interrupt", async () => {
    const { child, faux, session } = await setup();
    const held = holdResponse();
    const abort = session.abort.bind(session);
    const gate = Promise.withResolvers<void>();
    vi.spyOn(session, "abort").mockImplementationOnce(async () => {
      await gate.promise;
      return abort();
    });
    faux.setResponses([held.response, fauxAssistantMessage("continued answer")]);

    const pending = child.run("First");
    await held.started;
    const aborted = child.abort();
    child.interrupt("Continue differently");
    gate.resolve();
    await aborted;

    expect(await pending).toMatchObject({ outcome: "done", output: "continued answer" });
  });

  it("rejects an interrupt when no run is in progress", async () => {
    const { child, faux } = await setup();
    expect(() => child.interrupt("Too early")).toThrow("Subsession is not running");
    faux.setResponses([fauxAssistantMessage("answer")]);
    await child.run("Task");
    expect(() => child.interrupt("Too late")).toThrow("Subsession is not running");
    expect(child.activity().entries).toEqual([{ kind: "task", text: "Task" }]);
  });
});

describe("subsession resume", () => {
  it("reopens a subsession by id with its transcript, agent, name, and accumulated usage", async () => {
    const { child, faux, request, store } = await setup();
    let seen: string[] = [];
    faux.setResponses([fauxAssistantMessage("first answer"), (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("second answer");
    }]);
    const first = await child.run("First");
    await child.dispose();

    const resumed = await openSubsession({ ...request, id: child.id, agent: "missing-profile", name: undefined }, store);
    onTestFinished(() => resumed.dispose());
    const second = await resumed.run("Second");

    expect(resumed.id).toBe(child.id);
    expect(seen).toEqual(["First", "Second"]);
    expect(second).toMatchObject({ outcome: "done", output: "second answer" });
    const record = await store.find(child.id);
    expect(record).toMatchObject({ agent: "worker", by: "agent", name: "test_task" });
    expect(record!.usage.output).toBe(first.usage.output + second.usage.output);
    expect(record!.usage.cost).toBe(0.5);
  });

  it("rejects an unknown id and a subsession of another main session without creating a session", async () => {
    const { child, faux, request, ctx, store } = await setup();
    faux.setResponses([fauxAssistantMessage("answer")]);
    await child.run("Task");
    const foreign = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "other-parent" } };

    await expect(openSubsession({ ...request, id: "missing" }, store)).rejects.toThrow("Subsession not found: missing");
    await expect(openSubsession({ ...request, id: child.id, ctx: foreign }, store)).rejects.toThrow("Subsession not found");
    expect(createAgentSession).toHaveBeenCalledOnce();
  });
});

describe("subsession records", () => {
  it("rejects an unknown agent profile before creating a session", async () => {
    const { request, store } = await prepare();
    await expect(openSubsession({ ...request, agent: "missing-profile" }, store)).rejects.toThrow();
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(await store.named("parent-session")).toEqual(new Map());
  });

  it("writes the record when the subsession opens", async () => {
    const { child, store } = await setup();
    expect(await store.find(child.id)).toEqual({
      agent: "worker", pid: "parent-session", by: "agent", name: "test_task", usage: { input: 0, output: 0, cost: 0 },
    });
    expect(await store.named("parent-session")).toEqual(new Map([["test_task", { id: child.id, agent: "worker" }]]));
  });

  it("disposes the session and rejects when the record cannot be written at open", async () => {
    const { request, store, storePath, created } = await prepare();
    created.prepare = (session) => { vi.spyOn(session, "dispose"); };
    await writeFile(storePath, "broken JSON");
    await expect(openSubsession(request, store)).rejects.toThrow();
    expect(created.sessions[0]!.dispose).toHaveBeenCalledOnce();
  });

  it("reports a finished run as an error when its record cannot be saved", async () => {
    const { child, faux, storePath } = await setup();
    faux.setResponses([fauxAssistantMessage("answer")]);
    await writeFile(storePath, "broken JSON");
    const result = await child.run("Task");
    expect(result.outcome).toBe("error");
    expect(result.output).not.toBe("answer");
    expect(await readFile(storePath, "utf8")).toBe("broken JSON");
  });

  it("records a subsession opened without a name as started by the user under a default name", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 4, 9, 3, 5) });
    onTestFinished(() => { vi.useRealTimers(); });
    const { child, store } = await setup({});
    expect(await store.find(child.id)).toMatchObject({ by: "user", name: "untitled_20261204090305" });
    expect(await store.named("parent-session")).toEqual(new Map());
  });

  it.each([
    ["# Plan: Migrate auth module to OAuth 2", "migrate_auth_module_to_oauth_2"],
    ["# Plain title", "plain_title"],
    ["Preamble\n\n# Plan: First: Detail\n\n# Second", "first_detail"],
    ["# One two three four five six seven eight", "one_two_three_four_five_six"],
    ["#  Plan:  Fix `login()` & logout!  ", "fix_login_logout"],
  ])("replaces the default name with one derived from %j", async (output, name) => {
    const { child, faux, store } = await setup({});
    faux.setResponses([fauxAssistantMessage(output)]);
    await child.run("Task");
    expect(await store.find(child.id)).toMatchObject({ by: "user", name });
  });

  it.each(["No heading", "## Not a title", "# Plan:   ", "# ???"])("keeps the default name after output %j", async (output) => {
    const { child, faux, store } = await setup({});
    const before = (await store.find(child.id))!.name;
    faux.setResponses([fauxAssistantMessage(output)]);
    await child.run("Task");
    expect((await store.find(child.id))!.name).toBe(before);
  });

  it("keeps the default name after a failed run and a derived name after later runs", async () => {
    const { child, faux, store } = await setup({});
    const before = (await store.find(child.id))!.name;
    faux.setResponses([
      fauxAssistantMessage("# Plan: Failed attempt", { stopReason: "error", errorMessage: "# Plan: Provider failed" }),
      fauxAssistantMessage("# Plan: First plan"),
      fauxAssistantMessage("# Plan: Second plan"),
    ]);
    await child.run("First");
    expect((await store.find(child.id))!.name).toBe(before);
    await child.run("Second");
    expect((await store.find(child.id))!.name).toBe("first_plan");
    await child.run("Third");
    expect((await store.find(child.id))!.name).toBe("first_plan");
  });

  it("keeps the name of a subagent whatever its output", async () => {
    const { child, faux, store } = await setup({ name: "untitled_20261204090305" });
    faux.setResponses([fauxAssistantMessage("# Plan: Other name")]);
    await child.run("Task");
    expect(await store.find(child.id)).toMatchObject({ by: "agent", name: "untitled_20261204090305" });
  });
});

describe("subsession disposal", () => {
  it("shuts the session's extensions down before disposing it, and only once", async () => {
    const { child, session } = await setup();
    const steps: string[] = [];
    const emit = session.extensionRunner.emit.bind(session.extensionRunner);
    vi.spyOn(session.extensionRunner, "emit").mockImplementation(async (event) => {
      steps.push(event.type);
      return emit(event);
    });
    const dispose = session.dispose.bind(session);
    vi.spyOn(session, "dispose").mockImplementation(() => {
      steps.push("dispose");
      dispose();
    });

    await Promise.all([child.dispose(), child.dispose()]);
    await child.dispose();

    expect(steps).toEqual(["session_shutdown", "dispose"]);
  });

  it("disposes the session even when the shutdown fails", async () => {
    const { request, store, created } = await prepare();
    const child = await openSubsession(request, store);
    const session = created.sessions[0]!;
    vi.spyOn(session.extensionRunner, "emit").mockRejectedValue(new Error("shutdown failed"));
    vi.spyOn(session, "dispose");
    await expect(child.dispose()).rejects.toThrow("shutdown failed");
    expect(session.dispose).toHaveBeenCalledOnce();
  });
});
