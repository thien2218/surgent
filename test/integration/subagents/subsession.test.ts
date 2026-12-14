import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openSubsession } from "../../../src/subagents/subsession.js";
import type { RunEvent } from "../../../src/subagents/types.js";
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
  const events: RunEvent[] = [];
  child.subscribe((event) => { events.push(event); });
  return { ...fixture, child, events, session: fixture.created.sessions[0]! };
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

  it("reports the accumulated cost and the context usage at the start of a run and after each model response", async () => {
    const { child, faux, events, cwd } = await setup();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: join(cwd, ".pi", "agents", "worker.md") }), { stopReason: "toolUse" }),
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
    ]);

    const first = await child.run("First");
    const second = await child.run("Second");

    expect(first.usage.cost).toBe(0.5);
    expect(second.usage.cost).toBe(0.25);
    const usage = events.filter((event) => event.type === "usage");
    expect(usage.map((event) => event.cost)).toEqual([0, 0.25, 0.5, 0.5, 0.75]);
    expect(usage[0]!.context).toMatchObject({ contextWindow: 10_000 });
    expect(usage[2]!.context!.percent).toBeGreaterThan(0);
    expect(usage[4]!.context!.percent).toBeGreaterThan(usage[2]!.context!.percent!);
  });

  it("reports tool calls as they start and end", async () => {
    const { child, faux, events, cwd } = await setup();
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
    const tools = events.filter((event) => event.type !== "usage");
    expect(tools).toHaveLength(6);
    expect(tools).toEqual(expect.arrayContaining([
      { type: "tool_start", id: "found", name: "read", summary: path },
      { type: "tool_start", id: "missing", name: "read", summary: join(cwd, "missing.txt") },
      { type: "tool_start", id: "pathless", name: "read", summary: "" },
      { type: "tool_end", id: "found", error: false },
      { type: "tool_end", id: "missing", error: true },
      { type: "tool_end", id: "pathless", error: true },
    ]));
  });

  it("stops reporting to a listener that unsubscribed", async () => {
    const { child, faux, events } = await setup();
    const later: RunEvent[] = [];
    const unsubscribe = child.subscribe((event) => { later.push(event); });
    faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
    await child.run("First");
    unsubscribe();
    await child.run("Second");
    expect(later).toHaveLength(2);
    expect(events).toHaveLength(4);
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
