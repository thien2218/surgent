import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PROMPT_THEME } from "../../helpers/prompt.js";
import { holdResponse, registerSetup, routeResponses, type SetupOptions } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

type Factory = (tui: TUI, theme: typeof PROMPT_THEME) => Component;

function tasks(...names: string[]) {
  return names.map((name) => ({ name, agent: "worker", task: `Task ${name}` }));
}

async function setup(names: string[], options: SetupOptions = {}) {
  const fixture = await registerSetup(options);
  const routes = Object.fromEntries(names.map((name) => [`Task ${name}`, [holdResponse().response]]));
  routeResponses(fixture.faux, routes);
  if (names.length > 0) await fixture.call("subagents", { tasks: tasks(...names) });

  const settled = (aborted: boolean) =>
    fixture.extension.event("agent_settled")({ type: "agent_settled", aborted }, fixture.ctx);
  const draw = () => {
    const factory = fixture.ui.setWidget.mock.calls.at(-1)?.[1] as Factory | undefined;
    if (typeof factory !== "function") throw new Error("No widget is set");
    return factory(fixture.tui, PROMPT_THEME);
  };
  return { ...fixture, settled, draw };
}

describe("subagents widget", () => {
  it("is set above the editor while a subagent is active and cleared when none is", async () => {
    const { call, ui, draw, sendMessage } = await setup(["one", "two"]);
    expect(ui.setWidget).toHaveBeenCalledExactlyOnceWith("subagents", expect.any(Function));
    const lines = draw().render(60);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("── subagents ─");
    expect(lines.slice(1).map((line) => line.trim().split(" ").slice(0, 2).join(" "))).toEqual([
      "● worker::one", "● worker::two",
    ]);

    await call("steer", { name: "one", stop: true });
    await vi.waitFor(async () => expect(await call("subagents", { list: true })).toContain("worker::one idle"));
    expect(ui.setWidget).toHaveBeenCalledOnce();
    expect(draw().render(60)).toHaveLength(2);

    await call("steer", { name: "two", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(ui.setWidget).toHaveBeenLastCalledWith("subagents", undefined);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
  });

  it("appears again when a subagent starts after the widget was cleared", async () => {
    const { call, faux, ui, sendMessage } = await setup([]);
    expect(ui.setWidget).not.toHaveBeenCalled();
    routeResponses(faux, { "Task one": [fauxAssistantMessage("Answer")], "Task two": [holdResponse().response] });
    await call("subagents", { tasks: tasks("one") });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    await call("subagents", { tasks: tasks("two") });
    expect(ui.setWidget.mock.calls.map(([, content]) => typeof content)).toEqual(["function", "undefined", "function"]);
  });

  it("is refreshed on every change of a subagent and once per second while it is shown", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { call, tui, draw, sendMessage } = await setup(["one"]);
    draw();
    const render = vi.mocked(tui.requestRender);
    render.mockClear();

    await call("steer", { name: "one", message: "Also check the middleware" });
    expect(render).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(999);
    expect(render).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(render).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2000);
    expect(render).toHaveBeenCalledTimes(4);

    await call("steer", { name: "one", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    render.mockClear();
    vi.advanceTimersByTime(5000);
    expect(render).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is cleared when the session shuts down", async () => {
    const { ui, shutdown } = await setup(["one"]);
    await shutdown();
    expect(ui.setWidget).toHaveBeenLastCalledWith("subagents", undefined);
  });

  it.each(["rpc", "print", "json"] as const)("is not shown in %s mode", async (runMode) => {
    const { call, ui } = await setup(["one"], { runMode });
    expect(await call("subagents", { list: true })).toBe("worker::one running");
    expect(ui.setWidget).not.toHaveBeenCalled();
  });
});

describe("stopping subagents on an aborted main agent turn", () => {
  it("stops every subagent and records the result without a turn", async () => {
    const { settled, sendMessage } = await setup(["one", "two"]);

    await settled(true);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    const [message, options] = sendMessage.mock.calls[0]!;
    expect(message.content).toBe([
      "Subagents finished (2)",
      '<subagent name="worker::one" outcome="aborted by user">\nNo output\n</subagent>',
      '<subagent name="worker::two" outcome="aborted by user">\nNo output\n</subagent>',
    ].join("\n\n"));
    expect(message.details).toMatchObject([{ stopCause: "interrupt" }, { stopCause: "interrupt" }]);
    expect(options).toEqual({ triggerTurn: false });
  });

  it("records a group without a turn when only some of its members were stopped by the abort", async () => {
    const { call, faux, settled, sendMessage } = await setup([]);
    routeResponses(faux, { "Task one": [fauxAssistantMessage("Answer")], "Task two": [holdResponse().response] });
    await call("subagents", { tasks: tasks("one", "two") });
    await vi.waitFor(async () => expect(await call("subagents", { list: true })).toContain("worker::one idle"));

    await settled(true);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    const [message, options] = sendMessage.mock.calls[0]!;
    expect(message.content).toBe([
      "Subagents finished (2)",
      '<subagent name="worker::one" outcome="done">\nAnswer\n</subagent>',
      '<subagent name="worker::two" outcome="aborted by user">\nNo output\n</subagent>',
    ].join("\n\n"));
    expect(options).toEqual({ triggerTurn: false });
  });

  it("starts a turn with the result of subagents that the main agent stopped", async () => {
    const { call, sendMessage } = await setup(["one"]);
    await call("steer", { name: "one", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0]![1]).toEqual({ triggerTurn: true, deliverAs: "steer" });
  });

  it("keeps subagents running when a main agent turn settles on its own", async () => {
    const { settled, call, sendMessage } = await setup(["one"]);
    await settled(false);
    expect(await call("subagents", { list: true })).toBe("worker::one running");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does nothing when no subagent is active or the session shut down", async () => {
    const { settled, shutdown, sendMessage } = await setup([]);
    await settled(true);
    await shutdown();
    await settled(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
