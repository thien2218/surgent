import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createEventBus, type ExtensionToolContext, type MessageRenderer, type MessageRenderOptions } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import subagents, { hasActive, register, takeActivity } from "../../../src/subagents/index.js";
import { recordExtension } from "../../helpers/extension.js";
import { PROMPT_THEME } from "../../helpers/prompt.js";
import { holdResponse, registerSetup, routeResponses } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

function tasks(...names: string[]) {
  return names.map((name) => ({ name, agent: "worker", task: `Task ${name}` }));
}

function held(...names: string[]) {
  return Object.fromEntries(names.map((name) => [`Task ${name}`, [holdResponse().response]]));
}

describe("subagents tool", () => {
  it("is registered for the model only, next to steer and the renderers of both message types", async () => {
    const { extension, registerMessageRenderer } = await registerSetup();
    expect(extension.tool("subagents")).toMatchObject({ name: "subagents", exposure: "model-only" });
    expect(extension.tool("steer")).toMatchObject({ name: "steer", exposure: "model-only" });
    expect(registerMessageRenderer.mock.calls).toEqual([
      ["subagents", expect.any(Function)], ["steer", expect.any(Function)],
    ]);
  });

  it("returns the number of subagents started while they are still running", async () => {
    const { call, faux, sendMessage } = await registerSetup();
    routeResponses(faux, held("one", "two", "three"));
    expect(await call("subagents", { tasks: tasks("one") })).toBe("Started 1 subagent.");
    expect(await call("subagents", { tasks: tasks("two", "three") })).toBe("Started 2 subagents.");
    expect(await call("subagents", { list: true })).toBe("worker::one running\nworker::three running\nworker::two running");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("lists every subagent sorted by name with its label and state, or says there are none", async () => {
    const { call, faux, sendMessage } = await registerSetup();
    expect(await call("subagents", { list: true })).toBe("No subagents.");
    routeResponses(faux, { "Task zeta": [fauxAssistantMessage("Zeta answer")], ...held("alpha") });
    await call("subagents", { tasks: tasks("zeta") });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    await call("subagents", { tasks: tasks("alpha") });
    expect(await call("subagents", { list: true })).toBe("worker::alpha running\nworker::zeta idle");
  });

  it.each([
    [{}],
    [{ list: false }],
    [{ tasks: tasks("one"), list: true }],
    [{ tasks: tasks("one"), list: false }],
  ])("rejects the call %j", async (params) => {
    const { call } = await registerSetup();
    await expect(call("subagents", params)).rejects.toThrow(/^tasks or list required, not both$/);
    expect(await call("subagents", { list: true })).toBe("No subagents.");
  });

  it("rejects an empty task list", async () => {
    const { call } = await registerSetup();
    await expect(call("subagents", { tasks: [] })).rejects.toThrow(/^tasks: must not be empty$/);
  });

  it("rejects a call with one line per problem and starts nothing", async () => {
    const { call, sendMessage } = await registerSetup();
    const params = { tasks: [
      { name: "Bad Name", agent: "worker", task: "One" },
      { name: "second_task", task: "Two" },
      { name: "third_task", agent: "missing", task: "Three" },
      { name: "second_task", agent: "worker", task: "Four" },
    ] };
    await expect(call("subagents", params)).rejects.toMatchObject({ message: [
      "tasks[0].name: must be snake_case with at most 6 words",
      "tasks[1].agent: missing agent for new task",
      "tasks[2].agent: unknown agent",
      "tasks[3].name: duplicate of tasks[1].name",
    ].join("\n") });
    expect(await call("subagents", { list: true })).toBe("No subagents.");
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("starts more subagents than fit in one call of the old cap and rejects an active name", async () => {
    const { call, faux } = await registerSetup();
    const names = ["one", "two", "three", "four", "five", "six", "seven"];
    routeResponses(faux, held(...names));
    expect(await call("subagents", { tasks: tasks(...names) })).toBe("Started 7 subagents.");
    await expect(call("subagents", { tasks: tasks("one") })).rejects.toThrow(
      /^tasks\[0\]\.name: task already running\ntasks\[0\]\.agent: must be omitted when resuming$/,
    );
    expect((await call("subagents", { list: true })).split("\n")).toHaveLength(7);
  });

  it("tells the main agent how to size a call in its description", async () => {
    const { extension } = await registerSetup();
    expect(extension.tool("subagents").description).toBe([
      "Start or resume background subagents, one per task, or list them. Results arrive later in one message.",
      "Use as few subagents as possible, but enough that each task stays small enough for one subagent to handle effectively.",
    ].join("\n"));
  });

  it("fails while no session has started", async () => {
    const extension = recordExtension({ events: createEventBus(), registerMessageRenderer: vi.fn() });
    register(extension.api);
    const execute = () => extension.tool("subagents").execute("call", { list: true }, undefined, undefined, {} as ExtensionToolContext);
    await expect(execute()).rejects.toThrow("Subagents are unavailable");
  });

  it("stops the subagents of a session that is replaced, without a result", async () => {
    const { call, faux, created, extension, ctx, sendMessage } = await registerSetup();
    routeResponses(faux, held("one"));
    await call("subagents", { tasks: tasks("one") });
    const dispose = vi.spyOn(created.sessions[0]!, "dispose");

    await extension.event("session_start")({ type: "session_start", reason: "new" }, ctx);

    expect(dispose).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(await call("subagents", { list: true })).toBe("worker::one idle");
  });

  it("stops active subagents without a result when the session shuts down", async () => {
    const { call, faux, created, shutdown, sendMessage } = await registerSetup();
    routeResponses(faux, held("one"));
    await call("subagents", { tasks: tasks("one") });
    const dispose = vi.spyOn(created.sessions[0]!, "dispose");
    await shutdown();
    expect(dispose).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    await expect(call("subagents", { list: true })).rejects.toThrow("Subagents are unavailable");
  });
});

describe("subagents lookups", () => {
  it("registers the extension through its default export", () => {
    const extension = recordExtension({ events: createEventBus(), registerMessageRenderer: vi.fn() });
    subagents(extension.api);
    expect(extension.tool("subagents").name).toBe("subagents");
    expect(extension.tool("steer").name).toBe("steer");
    expect(extension.shortcut("ctrl+alt+s").description).toBe("Select a subagent to steer");
  });

  it("answers false without the extension and before a session starts", () => {
    const bare = recordExtension({ events: createEventBus() });
    expect(hasActive(bare.api)).toBe(false);
    expect(takeActivity(bare.api)).toBe(false);

    const extension = recordExtension({ events: createEventBus(), registerMessageRenderer: vi.fn() });
    register(extension.api);
    expect(hasActive(extension.api)).toBe(false);
    expect(takeActivity(extension.api)).toBe(false);
  });

  it("reports whether a subagent is active", async () => {
    const { call, faux, extension, sendMessage } = await registerSetup();
    routeResponses(faux, held("one"));
    expect(hasActive(extension.api)).toBe(false);

    await call("subagents", { tasks: tasks("one") });
    expect(hasActive(extension.api)).toBe(true);

    await call("steer", { name: "one", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(hasActive(extension.api)).toBe(false);
  });

  it("reports subagent activity once after it ended and on every turn while it lasts", async () => {
    const { call, faux, extension, sendMessage } = await registerSetup();
    routeResponses(faux, held("one"));
    expect(takeActivity(extension.api)).toBe(false);

    await call("subagents", { tasks: tasks("one") });
    expect(takeActivity(extension.api)).toBe(true);
    expect(takeActivity(extension.api)).toBe(true);

    await call("steer", { name: "one", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(takeActivity(extension.api)).toBe(true);
    expect(takeActivity(extension.api)).toBe(false);
  });

  it("answers false after the session shut down", async () => {
    const { call, faux, extension, shutdown } = await registerSetup();
    routeResponses(faux, held("one"));
    await call("subagents", { tasks: tasks("one") });
    await shutdown();
    expect(hasActive(extension.api)).toBe(false);
    expect(takeActivity(extension.api)).toBe(false);
  });
});

describe("steer tool", () => {
  it("steers, interrupts, and stops an active subagent, and rejects an idle one", async () => {
    const { call, faux, sendMessage, delivered } = await registerSetup();
    routeResponses(faux, { "Task one": [holdResponse().response, holdResponse().response] });
    await call("subagents", { tasks: tasks("one") });

    expect(await call("steer", { name: "one", message: "Also check the middleware" })).toBe("Steered one.");
    expect(await call("steer", { name: "one", stop: true, message: "Run only the auth tests" })).toBe("Interrupted one.");
    expect(await call("subagents", { list: true })).toBe("worker::one running");
    expect(await call("steer", { name: "one", stop: true })).toBe("Stopped one.");

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(delivered()).toEqual(["Subagents finished (1)\n\n## worker::one: aborted\nNo output"]);
    await expect(call("steer", { name: "one", message: "Too late" })).rejects.toThrow(/^name: subagent is idle$/);
    await expect(call("steer", { name: "one", stop: true })).rejects.toThrow(/^name: subagent is idle$/);
  });

  it("reports the reason when the subagent's session refuses the message", async () => {
    const { call, faux } = await registerSetup();
    routeResponses(faux, held("one"));
    await call("subagents", { tasks: tasks("one") });

    await expect(call("steer", { name: "one", message: "/permissions" })).rejects.toThrow(
      /^message: Extension command "\/permissions" cannot be queued\./,
    );
    expect(await call("subagents", { list: true })).toBe("worker::one running");
  });

  it("rejects an unknown name", async () => {
    const { call } = await registerSetup();
    await expect(call("steer", { name: "missing", stop: true })).rejects.toThrow(/^name: unknown subagent$/);
  });

  it.each([[{}], [{ stop: false }], [{ message: "  " }], [{ message: "", stop: false }]])(
    "requires a message or a stop for %j", async (params) => {
      const { call } = await registerSetup();
      await expect(call("steer", { name: "one", ...params })).rejects.toThrow(/^message or stop required$/);
    });
});

describe("subagents renderers", () => {
  const options = { outputPad: 0, keyHint: () => "ctrl+o to expand" } as unknown as MessageRenderOptions;
  const message = {
    role: "custom", customType: "subagents", display: true, timestamp: 0,
    content: "Subagents finished (2)\n\n## scout::auth_module_survey: done\nFinal answer\n\n## general::fix_login_redirect: aborted by user\nNo output",
    details: [
      { name: "auth_module_survey", agent: "scout", outcome: "done", usage: { input: 1, output: 1, cost: 0 } },
      { name: "fix_login_redirect", agent: "general", outcome: "aborted", stopCause: "user", usage: { input: 1, output: 1, cost: 0 } },
    ],
  } as Parameters<MessageRenderer>[0];

  async function lines(expanded: boolean) {
    const { registerMessageRenderer } = await registerSetup();
    const renderer = registerMessageRenderer.mock.calls[0]![1];
    const component = renderer(message, { ...options, expanded }, PROMPT_THEME)!;
    return component.render(80).map((line) => stripTerminalSequences(line).trimEnd()).filter(Boolean);
  }

  it("renders a group message as a summary of labels and outcomes", async () => {
    expect(await lines(false)).toEqual([
      "Subagents finished (2) (ctrl+o to expand)",
      "  scout::auth_module_survey done",
      "  general::fix_login_redirect aborted by user",
    ]);
  });

  it("renders the full text of an expanded group message", async () => {
    expect(await lines(true)).toEqual(message.content.toString().split("\n").filter(Boolean));
  });

  it("renders a steer message as its text", async () => {
    const { registerMessageRenderer } = await registerSetup();
    const renderer = registerMessageRenderer.mock.calls[1]![1];
    const steer = { ...message, customType: "steer", content: "User steered general::fix_login_redirect: also cover\nthe logout path", details: undefined };
    const component = renderer(steer, { ...options, expanded: false }, PROMPT_THEME)!;
    expect(component.render(80).map((line) => stripTerminalSequences(line).trimEnd()).filter(Boolean)).toEqual([
      "User steered general::fix_login_redirect: also cover", "the logout path",
    ]);
  });

  it("renders the calls of both tools on one line per task or target", async () => {
    const { extension } = await registerSetup();
    const render = (name: string, args: unknown) => extension.tool(name).renderCall!(args, PROMPT_THEME, { isPartial: true } as never)
      .render(60).map((line) => stripTerminalSequences(line).trimEnd());
    expect(render("subagents", { list: true })).toEqual(["subagents list"]);
    expect(render("subagents", { tasks: [
      { name: "auth_module_survey", agent: "scout", task: "Depth: quick\nSurvey the auth module and report every entry point" },
      { name: "fix_login_redirect", task: "Continue" },
    ] })).toEqual([
      "subagents 2 tasks",
      '  scout::auth_module_survey "Depth: quick Survey the auth …"',
      '  resume::fix_login_redirect "Continue"',
    ]);
    expect(render("steer", { name: "fix_login_redirect", stop: true, message: "Run only\nthe auth tests" })).toEqual([
      'steer fix_login_redirect stop "Run only the auth tests"',
    ]);
  });
});
