import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, type AgentBeforeSettleEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { holdResponse, registerSetup, routeResponses, type SetupOptions } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

const TURN = { triggerTurn: true, deliverAs: "steer" };

function gated(text: string) {
  const gate = Promise.withResolvers<void>();
  const response = async () => {
    await gate.promise;
    return fauxAssistantMessage(text);
  };
  return { response, finish: gate.resolve };
}

function draft(...sections: string[]) {
  return {
    type: "custom_message", customType: "subagents", display: true,
    content: [`Subagents finished (${sections.length})`, ...sections].join("\n\n"),
  };
}

type Listener = () => void;
type Listen = (name: string, listener: Listener) => NodeJS.Process;

function captureSignals() {
  const listeners = { SIGTERM: new Set<Listener>(), SIGHUP: new Set<Listener>() };
  const find = (name: string) => (name === "SIGTERM" || name === "SIGHUP" ? listeners[name] : undefined);
  const add = process.on.bind(process) as Listen;
  const remove = process.off.bind(process) as Listen;
  const on = vi.spyOn(process, "on").mockImplementation(((name: string, listener: Listener) => {
    const found = find(name);
    if (!found) return add(name, listener);
    found.add(listener);
    return process;
  }) as typeof process.on);
  const off = vi.spyOn(process, "off").mockImplementation(((name: string, listener: Listener) => {
    const found = find(name);
    if (!found) return remove(name, listener);
    found.delete(listener);
    return process;
  }) as typeof process.off);
  onTestFinished(() => {
    on.mockRestore();
    off.mockRestore();
  });
  return {
    send(name: keyof typeof listeners) { for (const listener of [...listeners[name]]) listener(); },
    count: () => ({ SIGTERM: listeners.SIGTERM.size, SIGHUP: listeners.SIGHUP.size }),
  };
}

async function setup(options: SetupOptions = { runMode: "print" }) {
  const signals = captureSignals();
  const fixture = await registerSetup(options);
  const start = (...names: string[]) =>
    fixture.call("subagents", { tasks: names.map((name) => ({ name, agent: "worker", task: `Task ${name}` })) });
  const settle = (entries: AgentBeforeSettleEvent["entries"] = []) => {
    const event = { type: "agent_before_settle", entries, continue: false, outcome: "completed" } as AgentBeforeSettleEvent;
    const result = Promise.resolve(fixture.extension.event("agent_before_settle")(event, fixture.ctx));
    const state = { done: false };
    void result.then(() => { state.done = true; });
    return { result, state };
  };
  const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  const idle = (name: string) => vi.waitFor(async () => {
    expect(await fixture.call("subagents", { list: true })).toContain(`worker::${name} idle`);
  });
  return { ...fixture, signals, start, settle, tick, idle };
}

describe("held delivery", () => {
  it.each(["print", "json"] as const)("holds a settle in %s mode until the group is complete and continues with its result", async (runMode) => {
    const { faux, start, settle, tick, idle, sendMessage } = await setup({ runMode });
    const one = gated("First answer");
    const two = gated("Second answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [two.response] });
    await start("one", "two");

    const held = settle();
    one.finish();
    await idle("one");
    await tick();
    expect(held.state.done).toBe(false);

    two.finish();
    expect(await held.result).toEqual({
      entries: [{
        ...draft('<subagent name="worker::one" outcome="done">\nFirst answer\n</subagent>', '<subagent name="worker::two" outcome="done">\nSecond answer\n</subagent>'),
        details: [expect.objectContaining({ name: "one", outcome: "done" }), expect.objectContaining({ name: "two", outcome: "done" })],
      }],
      continue: true,
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("waits for two groups that finish at different times and returns both in the order they finished", async () => {
    const { faux, start, settle, tick, idle, sendMessage } = await setup();
    const one = gated("First answer");
    const two = gated("Second answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [two.response] });
    await start("one");
    await start("two");

    const held = settle();
    two.finish();
    await idle("two");
    await tick();
    expect(held.state.done).toBe(false);

    one.finish();
    expect(await held.result).toMatchObject({
      entries: [draft('<subagent name="worker::two" outcome="done">\nSecond answer\n</subagent>'), draft('<subagent name="worker::one" outcome="done">\nFirst answer\n</subagent>')],
      continue: true,
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the entries proposed by earlier handlers", async () => {
    const { faux, start, settle } = await setup();
    const one = gated("Answer");
    routeResponses(faux, { "Task one": [one.response] });
    await start("one");
    const earlier = { type: "custom", customType: "note", data: 1 } as const;

    const held = settle([earlier]);
    one.finish();
    expect(await held.result).toMatchObject({ entries: [earlier, draft('<subagent name="worker::one" outcome="done">\nAnswer\n</subagent>')], continue: true });
  });

  it("settles at once while no subagent is active", async () => {
    const { faux, start, settle, sendMessage } = await setup();
    expect(await settle().result).toBeUndefined();

    routeResponses(faux, { "Task one": [fauxAssistantMessage("Answer")] });
    await start("one");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(await settle().result).toBeUndefined();
  });

  it("delivers a group that completes during a turn like the live delivery", async () => {
    const { faux, start, sendMessage } = await setup();
    routeResponses(faux, { "Task one": [fauxAssistantMessage("Answer")] });
    await start("one");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    const [message, options] = sendMessage.mock.calls[0]!;
    expect(message).toMatchObject({ customType: "subagents", content: 'Subagents finished (1)\n\n<subagent name="worker::one" outcome="done">\nAnswer\n</subagent>' });
    expect(options).toEqual(TURN);
  });

  it("holds again at the next settle for groups started by the continuation", async () => {
    const { faux, start, settle, sendMessage } = await setup();
    const one = gated("First answer");
    const two = gated("Second answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [two.response] });
    await start("one");
    const first = settle();
    one.finish();
    expect(await first.result).toMatchObject({ entries: [draft('<subagent name="worker::one" outcome="done">\nFirst answer\n</subagent>')], continue: true });

    await start("two");
    const second = settle();
    two.finish();
    expect(await second.result).toMatchObject({ entries: [draft('<subagent name="worker::two" outcome="done">\nSecond answer\n</subagent>')], continue: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(["SIGTERM", "SIGHUP"] as const)("ends the hold on %s, stops the subagents, and returns the completed group without continuing", async (name) => {
    const { faux, signals, start, settle, idle, sendMessage } = await setup();
    const one = gated("First answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [holdResponse().response] });
    await start("one");
    await start("two");

    const held = settle();
    one.finish();
    await idle("one");
    expect(held.state.done).toBe(false);

    signals.send(name);
    const result = await held.result;
    expect(result).toMatchObject({ entries: [draft('<subagent name="worker::one" outcome="done">\nFirst answer\n</subagent>')] });
    expect(result).not.toHaveProperty("continue");

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    const [message, options] = sendMessage.mock.calls[0]!;
    expect(message.content).toBe('Subagents finished (1)\n\n<subagent name="worker::two" outcome="aborted by user">\nNo output\n</subagent>');
    expect(options).toEqual({ triggerTurn: false });
  });

  it("returns nothing for a signal during the hold before any group is complete", async () => {
    const { faux, signals, start, settle, sendMessage } = await setup();
    routeResponses(faux, { "Task one": [holdResponse().response] });
    await start("one");

    const held = settle();
    signals.send("SIGTERM");
    expect(await held.result).toBeUndefined();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0]![1]).toEqual({ triggerTurn: false });
  });

  it("listens for both signals only while it waits for groups", async () => {
    const { faux, signals, start, settle, sendMessage } = await setup();
    const one = gated("Answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [holdResponse().response] });
    expect(await settle().result).toBeUndefined();
    expect(vi.mocked(process.on).mock.calls.filter(([name]) => name === "SIGTERM" || name === "SIGHUP")).toEqual([]);

    await start("one");
    expect(signals.count()).toEqual({ SIGTERM: 0, SIGHUP: 0 });
    const first = settle();
    expect(signals.count()).toEqual({ SIGTERM: 1, SIGHUP: 1 });
    one.finish();
    await first.result;
    expect(signals.count()).toEqual({ SIGTERM: 0, SIGHUP: 0 });

    await start("two");
    const second = settle();
    expect(signals.count()).toEqual({ SIGTERM: 1, SIGHUP: 1 });
    signals.send("SIGHUP");
    await second.result;
    expect(signals.count()).toEqual({ SIGTERM: 0, SIGHUP: 0 });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
  });

  it("ends the hold without a result when the session shuts down", async () => {
    const { faux, signals, start, settle, idle, shutdown, sendMessage, extension } = await setup();
    const one = gated("First answer");
    routeResponses(faux, { "Task one": [one.response], "Task two": [holdResponse().response] });
    await start("one");
    await start("two");

    const held = settle();
    one.finish();
    await idle("one");
    await shutdown();
    expect(await held.result).toBeUndefined();
    expect(signals.count()).toEqual({ SIGTERM: 0, SIGHUP: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(() => extension.event("agent_before_settle")).toThrow("Missing event registration");
  });

  it.each(["tui", "rpc"] as const)("does not hold a settle in %s mode", async (runMode) => {
    const { extension } = await setup({ runMode });
    expect(() => extension.event("agent_before_settle")).toThrow("Missing event registration");
  });
});
