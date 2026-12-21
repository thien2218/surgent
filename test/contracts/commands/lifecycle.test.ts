import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import commands from "../../../src/commands/index.js";
import { createState } from "../../../src/state.js";
import {
  assistantMessage,
  commandContext,
  commandWorkspace,
  PLAN_ID,
  planMetadata,
  storePlans,
} from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: vi.fn(),
    DefaultResourceLoader: vi.fn(
      class {
        reload = vi.fn(async () => {});
      },
    ),
  };
});

beforeAll(() => {
  initTheme("dark", false);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAgentSession).mockReset();
  vi.unstubAllEnvs();
});

function sdkSession(
  manager: SessionManager,
  replies: Array<AssistantMessage | Error>,
  beforeReply: () => Promise<void>,
) {
  const listeners = new Set<Parameters<AgentSession["subscribe"]>[0]>();
  const session = {
    sessionId: manager.getSessionId(),
    messages: [],
    bindExtensions: vi.fn<AgentSession["bindExtensions"]>().mockResolvedValue(undefined),
    getAllTools: () => [],
    setActiveToolsByName: vi.fn<AgentSession["setActiveToolsByName"]>(),
    getContextUsage: () => undefined,
    subscribe: (listener: Parameters<AgentSession["subscribe"]>[0]) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    prompt: vi.fn<AgentSession["prompt"]>(async () => {
      await beforeReply();
      const reply = replies.shift() ?? assistantMessage("New plan output");
      if (reply instanceof Error) throw reply;
      manager.appendMessage(reply);
      for (const listener of listeners) listener({ type: "message_end", message: reply });
    }),
    abort: vi.fn<AgentSession["abort"]>().mockResolvedValue(undefined),
    steer: vi.fn(async (_text: string) => undefined),
    clearQueue: () => ({ steering: [], followUp: [] }),
    extensionRunner: { emit: vi.fn().mockResolvedValue(undefined) },
    dispose: vi.fn<AgentSession["dispose"]>(),
  };
  return session;
}

async function setup() {
  const cwd = await commandWorkspace();
  const home = join(cwd, "home");
  await mkdir(home);
  vi.stubEnv("HOME", home);
  await mkdir(join(cwd, ".pi", "agents"));
  for (const agent of ["planner", "documenter"]) {
    await writeFile(
      join(cwd, ".pi", "agents", `${agent}.md`),
      `---\ndescription: Test ${agent}\n---\nTest ${agent} instructions\n`,
    );
  }
  const extension = recordExtension({ events: createEventBus() });
  const state = createState(
    extension.api,
    { name: "assistant", body: "", meta: { description: "Test assistant" }, filePath: "" },
    "assistant",
  );
  onTestFinished(() => state.dispose());
  commands(extension.api);
  const context = commandContext(cwd);
  const replies: Array<AssistantMessage | Error> = [];
  const sessions: ReturnType<typeof sdkSession>[] = [];
  const beforeReply = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  vi.mocked(createAgentSession).mockImplementation(async (options) => {
    if (!options?.sessionManager) throw new Error("Missing SDK session manager");
    const session = sdkSession(options.sessionManager, replies, beforeReply);
    sessions.push(session);
    return { session: session as unknown as AgentSession } as Awaited<
      ReturnType<typeof createAgentSession>
    >;
  });
  const save = () =>
    context.interact((component) => {
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });
  const feedback = (text: string) =>
    context.interact((component) => {
      component.handleInput?.("\t");
      for (let index = 0; index < 3; index++) component.handleInput?.("\x1b[B");
      component.handleInput?.(text);
      component.handleInput?.("\r");
    });
  const dialog = (...keys: string[]) => {
    const gate = Promise.withResolvers<void>();
    beforeReply.mockImplementationOnce(() => gate.promise);
    context.interact((component) => {
      for (const key of keys) component.handleInput?.(key);
      gate.resolve();
    });
  };
  const run = (name: "init" | "plan", input = "") =>
    extension.command(name).handler(input, context.ctx);
  const seed = async (name = "saved_plan", pid = "parent-session") => {
    const manager = SessionManager.create(cwd, join(cwd, ".pi", "subsessions"));
    manager.appendMessage(assistantMessage("Saved plan output"));
    await storePlans(cwd, { [manager.getSessionId()]: planMetadata(name, pid) });
    return manager;
  };
  const stored = async () => JSON.parse(await readFile(join(cwd, ".pi", "subsessions.json"), "utf8"));
  return { cwd, extension, ...context, replies, sessions, beforeReply, save, feedback, dialog, run, seed, stored };
}

describe("command lifecycle", () => {
  it("registers documented commands and defers completions until a session starts", async () => {
    const { extension } = await setup();
    expect(extension.command("init").description).toContain("AGENTS.md");
    expect(extension.command("plan").description).toContain("plan");
    expect(extension.command("plan").getArgumentCompletions?.("")).toBeNull();
  });

  it("updates completion scope when session and workspace change", async () => {
    const { cwd, extension, ctx } = await setup();
    const otherCwd = await commandWorkspace();
    await storePlans(cwd, { [PLAN_ID]: planMetadata("First plan") });
    await storePlans(otherCwd, { other: planMetadata("Second plan", "other-parent") });
    const complete = extension.command("plan").getArgumentCompletions!;

    await extension.event("session_start")({ type: "session_start", reason: "startup" }, ctx);
    expect(await complete("")).toEqual([
      { value: PLAN_ID, label: "First plan", data: { subsessionId: PLAN_ID } },
    ]);
    await extension.event("session_start")(
      { type: "session_start", reason: "resume" },
      {
        ...ctx,
        cwd: otherCwd,
        sessionManager: { ...ctx.sessionManager, getSessionId: () => "other-parent" },
      },
    );
    expect(await complete("")).toEqual([
      { value: "other", label: "Second plan", data: { subsessionId: "other" } },
    ]);
  });

  it.each(["init", "plan"])("rejects headless /%s without creating a subsession", async (name) => {
    const { extension, ctx, ui } = await setup();

    await extension.command(name).handler("request", { ...ctx, hasUI: false });

    expect(ui.notify).toHaveBeenCalledWith(`/${name} requires interactive UI`, "error");
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(ui.custom).not.toHaveBeenCalled();
  });
});

describe("commands while the main agent or a subagent is busy", () => {
  const notice = (name: string) => `/${name} cannot start now. Run it again once the main agent and all subagents have finished`;

  it.each(["init", "plan"] as const)("refuses /%s during a main agent turn", async (name) => {
    const { run, ui, isIdle } = await setup();
    isIdle.mockReturnValue(false);

    await run(name, "request");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(notice(name), "warning");
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it.each(["init", "plan"] as const)("refuses /%s while a subagent is active", async (name) => {
    const { run, ui, extension } = await setup();
    extension.api.events.on("surgent:subagents:active", (reply) => {
      if (typeof reply === "function") reply(true);
    });

    await run(name, "request");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(notice(name), "warning");
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("starts when the main agent is idle and the lookup answers that no subagent is active", async () => {
    const { run, ui, sessions, extension, dialog } = await setup();
    extension.api.events.on("surgent:subagents:active", (reply) => {
      if (typeof reply === "function") reply(false);
    });
    dialog();

    await run("init");

    expect(sessions).toHaveLength(1);
    expect(ui.notify).toHaveBeenCalledWith("AGENTS.md initialization finished", "info");
  });
});

describe("/init contract", () => {
  it("runs the documenter instruction task in the run view, reports success, and clears the view", async () => {
    const { run, sessions, ui, dialog, stored } = await setup();
    dialog();

    await run("init");

    const session = sessions[0]!;
    expect(session.prompt).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("create or update AGENTS.md"),
    );
    const options = vi.mocked(DefaultResourceLoader).mock.calls[0]?.[0];
    expect(options?.systemPromptOverride?.("")).toContain("Test documenter instructions");
    expect((await stored())[session.sessionId]).toMatchObject({
      agent: "documenter",
      pid: "parent-session",
      by: "user",
    });
    expect(ui.setWidget).toHaveBeenCalledWith("documenter", expect.any(Function));
    expect(ui.custom).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("AGENTS.md initialization finished", "info");
    expect(session.extensionRunner.emit).toHaveBeenCalledWith({
      type: "session_shutdown",
      reason: "quit",
    });
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("documenter", undefined);
  });

  it("reports startup failure without executing a turn", async () => {
    const { run, sessions, ui } = await setup();
    vi.mocked(createAgentSession).mockRejectedValueOnce(new Error("SDK unavailable"));

    await run("init");

    expect(sessions).toEqual([]);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("SDK unavailable", "error");
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it("reports a failed run as an error", async () => {
    const { run, replies, sessions, ui, dialog } = await setup();
    replies.push(new Error("Execution failed"));
    dialog();

    await run("init");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("Execution failed", "error");
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("documenter", undefined);
  });

  it("stops on ctrl+d and ends with a notice", async () => {
    const { run, sessions, ui, dialog } = await setup();
    dialog("\x04");

    await run("init");

    expect(sessions[0]?.abort).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("AGENTS.md initialization stopped", "warning");
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("documenter", undefined);
  });

  it("sends typed text to the run as a steering message", async () => {
    const { run, sessions, ui, dialog } = await setup();
    dialog(..."Keep it short", "\r");

    await run("init");

    expect(sessions[0]?.steer).toHaveBeenCalledExactlyOnceWith("Keep it short");
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("AGENTS.md initialization finished", "info");
  });

  it("disposes the documenter when the run view cannot be shown", async () => {
    const { run, sessions, ui } = await setup();
    ui.setWidget.mockImplementationOnce(() => {
      throw new Error("Progress failed");
    });

    await expect(run("init")).rejects.toThrow("Progress failed");

    expect(sessions[0]?.prompt).not.toHaveBeenCalled();
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("documenter", undefined);
  });
});

describe("/plan contract", () => {
  it("starts a planner with trimmed input, names the plan after its heading, and opens its review", async () => {
    const { cwd, run, replies, sessions, save, dialog, stored, ui } = await setup();
    replies.push(assistantMessage("# Plan: Cache changes\n\nSteps"));
    dialog();
    save();

    await run("plan", "  Plan cache changes \n");

    const id = sessions[0]!.sessionId;
    expect(sessions[0]?.prompt).toHaveBeenCalledExactlyOnceWith("Plan cache changes");
    expect((await stored())[id]).toMatchObject({
      agent: "planner",
      pid: "parent-session",
      by: "user",
      name: "cache_changes",
    });
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("# Plan: Cache changes\n\nSteps\n");
    expect(ui.custom).toHaveBeenCalledTimes(2);
    expect(ui.setWidget).toHaveBeenCalledWith("planner", expect.any(Function));
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`/plan ${id}`), "info");
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the default name of a plan whose output has no heading", async () => {
    const { run, sessions, save, dialog, stored } = await setup();
    dialog();
    save();

    await run("plan", "Plan cache changes");

    expect((await stored())[sessions[0]!.sessionId].name).toMatch(/^untitled_\d{14}$/);
  });

  it.each(["id", "picker"])(
    "resumes a saved plan through %s without submitting another prompt",
    async (route) => {
      const { run, seed, sessions, save, interact, cwd, ui } = await setup();
      const manager = await seed();
      if (route === "picker") interact((component) => component.handleInput?.("\r"));
      save();

      await run("plan", route === "id" ? manager.getSessionId() : "");

      expect(sessions[0]?.sessionId).toBe(manager.getSessionId());
      expect(sessions[0]?.prompt).not.toHaveBeenCalled();
      expect(ui.setWidget).not.toHaveBeenCalled();
      expect(
        await readFile(join(cwd, ".pi", "plans", `${manager.getSessionId()}.md`), "utf8"),
      ).toBe("Saved plan output\n");
      expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    },
  );

  it("lists saved plans in the picker by name, sorted by name", async () => {
    const { cwd, run, interact } = await setup();
    await storePlans(cwd, {
      second: planMetadata("migrate_auth_module"),
      first: planMetadata("cache_strategy"),
    });
    let listed = "";
    interact((component) => {
      listed = component.render(100).join("\n");
      component.handleInput?.("\x1b");
    });

    await run("plan");

    expect(listed.indexOf("cache_strategy")).toBeGreaterThan(-1);
    expect(listed.indexOf("migrate_auth_module")).toBeGreaterThan(listed.indexOf("cache_strategy"));
  });

  it("resumes a plan saved in the old format", async () => {
    const { cwd, run, seed, sessions, save, stored } = await setup();
    const manager = await seed();
    const id = manager.getSessionId();
    const legacy = { agent: "planner", pid: "parent-session", title: "Saved plan", usage: { input: 0, output: 0, toolCalls: 0, cost: { total: 0 } } };
    await writeFile(join(cwd, ".pi", "subsessions.json"), JSON.stringify({ [id]: legacy }));
    save();

    await run("plan", id);

    expect(sessions[0]?.sessionId).toBe(id);
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("Saved plan output\n");
    expect((await stored())[id]).toMatchObject({ agent: "planner", by: "user", name: id });
  });

  it("warns on an empty plan list without creating a session", async () => {
    const { run, ui } = await setup();

    await run("plan");

    expect(ui.notify).toHaveBeenCalledWith("No stored plan sessions", "warning");
    expect(ui.custom).not.toHaveBeenCalled();
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it("starts no session when the picker is cancelled", async () => {
    const { run, seed, interact, ui } = await setup();
    await seed();
    interact((component) => component.handleInput?.("\x1b"));

    await run("plan");

    expect(createAgentSession).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it.each(["missing", "foreign"])(
    "rejects a %s plan ID without starting a session",
    async (kind) => {
      const { run, seed, ui } = await setup();
      const manager = kind === "foreign" ? await seed("foreign_plan", "other-parent") : undefined;

      await run("plan", manager?.getSessionId() ?? PLAN_ID);

      expect(createAgentSession).not.toHaveBeenCalled();
      expect(ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("Subsession not found:"),
        "error",
      );
      expect(ui.custom).not.toHaveBeenCalled();
      expect(ui.setWidget).not.toHaveBeenCalled();
    },
  );

  it("reports unavailable startup and skips the review", async () => {
    const { run, ui } = await setup();
    vi.mocked(createAgentSession).mockRejectedValueOnce(new Error("SDK unavailable"));

    await run("plan", "New request");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("SDK unavailable", "error");
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it("disposes a failed planner turn and reports its error before review", async () => {
    const { run, replies, sessions, ui, dialog } = await setup();
    replies.push(new Error("Planner failed"));
    dialog();

    await run("plan", "New request");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("Planner failed", "error");
    expect(ui.custom).toHaveBeenCalledOnce();
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
  });

  it.each([false, true])("reports picker deletion outcome when storage fails=%j", async (fails) => {
    const { cwd, seed, run, interact, ui, stored } = await setup();
    const manager = await seed();
    const notified = Promise.withResolvers<void>();
    ui.notify.mockImplementation(() => notified.resolve());
    interact(async (component) => {
      if (fails) await writeFile(join(cwd, ".pi", "subsessions.json"), "{broken");
      component.handleInput?.("\x04");
      component.handleInput?.("\r");
      await notified.promise;
      component.handleInput?.("\x1b");
    });

    await run("plan");

    expect(ui.notify).toHaveBeenCalledWith(
      fails ? "Failed to delete plan session" : "Deleted plan session",
      fails ? "error" : "info",
    );
    if (fails) {
      expect(await readFile(manager.getSessionFile()!, "utf8")).toContain("Saved plan output");
    } else {
      await expect(readFile(manager.getSessionFile()!)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await stored()).toEqual({});
    }
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("reports a plan whose record cannot be saved and skips the review", async () => {
    const { cwd, run, beforeReply, sessions, ui, dialog } = await setup();
    dialog();
    beforeReply.mockReset().mockImplementationOnce(async () => {
      await writeFile(join(cwd, ".pi", "subsessions.json"), "{broken");
    });

    await run("plan", "New request");

    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), "error");
    expect(sessions[0]?.extensionRunner.emit).toHaveBeenCalledWith({
      type: "session_shutdown",
      reason: "quit",
    });
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.custom).toHaveBeenCalledOnce();
  });

  it("disposes the planner when the review cannot be shown", async () => {
    const { run, sessions, ui, dialog } = await setup();
    dialog();
    ui.custom.mockRejectedValueOnce(new Error("Review failed"));

    await expect(run("plan", "New request")).rejects.toThrow("Review failed");

    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
  });
});

describe("/plan runs in the run view", () => {
  it("stops on ctrl+d, keeps the session for resume, and skips the review", async () => {
    const { cwd, run, sessions, ui, dialog, stored, save } = await setup();
    dialog("\x04");

    await run("plan", "New request");

    const id = sessions[0]!.sessionId;
    expect(sessions[0]?.abort).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(`Plan stopped. Resume with '/plan ${id}'`, "info");
    expect(ui.custom).toHaveBeenCalledOnce();
    expect(await stored()).toHaveProperty(id);
    await expect(readFile(join(cwd, ".pi", "plans", `${id}.md`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);

    save();
    await run("plan", id);

    expect(sessions[1]?.sessionId).toBe(id);
    expect(sessions[1]?.prompt).not.toHaveBeenCalled();
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("New plan output\n");
  });

  it("sends typed text to the planner as a steering message", async () => {
    const { run, sessions, dialog, save } = await setup();
    dialog(..."Also cover token rotation", "\r");
    save();

    await run("plan", "New request");

    expect(sessions[0]?.steer).toHaveBeenCalledExactlyOnceWith("Also cover token rotation");
    expect(sessions[0]?.prompt).toHaveBeenCalledOnce();
  });

  it("runs feedback in the run view and reviews the revised plan", async () => {
    const { cwd, run, replies, sessions, dialog, feedback, save, ui } = await setup();
    replies.push(assistantMessage("First plan"), assistantMessage("Revised plan"));
    dialog();
    feedback("Include rollback");
    dialog();
    save();

    await run("plan", "New request");

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.prompt).toHaveBeenNthCalledWith(2, "Include rollback");
    expect(ui.custom).toHaveBeenCalledTimes(4);
    expect(await readFile(join(cwd, ".pi", "plans", `${sessions[0]!.sessionId}.md`), "utf8")).toBe("Revised plan\n");
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the saved plan and ends without another review when a feedback run is stopped", async () => {
    const { cwd, run, replies, sessions, dialog, feedback, ui } = await setup();
    replies.push(assistantMessage("First plan"), assistantMessage("Partial revision"));
    dialog();
    feedback("Include rollback");
    dialog("\x04");

    await run("plan", "New request");

    const id = sessions[0]!.sessionId;
    expect(ui.custom).toHaveBeenCalledTimes(3);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(`Plan stopped. Resume with '/plan ${id}'`, "info");
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("First plan\n");
    expect(sessions[0]?.dispose).toHaveBeenCalledOnce();
  });

  it("reports a failed feedback run and reviews the earlier plan again", async () => {
    const { cwd, run, replies, sessions, dialog, feedback, save, interact, ui } = await setup();
    replies.push(assistantMessage("First plan"), new Error("Planner failed"));
    dialog();
    feedback("Include rollback");
    dialog();
    let reviewed = "";
    interact((component) => {
      reviewed = component.render(100).join("\n");
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });

    await run("plan", "New request");

    expect(ui.notify).toHaveBeenCalledWith("Planner failed", "error");
    expect(reviewed).toContain("First plan");
    expect(await readFile(join(cwd, ".pi", "plans", `${sessions[0]!.sessionId}.md`), "utf8")).toBe("First plan\n");
  });
});
