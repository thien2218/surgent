import { createEventBus, type BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildCwdSection } from "../../../src/agent/helpers.js";
import type { Agent } from "../../../src/agent/types.js";
import { createState, getState, STATE_EVENT } from "../../../src/state.js";
import { findPromptQueue, type PromptFactory, type PromptOptions, type PromptQueue } from "../../../src/prompt.js";
import { createBridge, viewPrompts } from "../../../src/subagents/sdk.js";
import { agentWorkspace } from "../../helpers/agent.js";
import { commandContext } from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";

const AGENT: Agent = {
  name: "worker", body: "Worker instructions", filePath: "/agents/worker.md",
  meta: { description: "Test worker", tools: ["read"] },
};

async function setup(prompts?: PromptQueue) {
  const { cwd } = await agentWorkspace();
  const { ctx } = commandContext(cwd);
  const parent = recordExtension({ events: createEventBus() });
  const state = createState(parent.api, {
    name: "assistant", body: "Parent instructions", meta: { description: "Parent" }, filePath: "",
  }, "assistant");
  onTestFinished(() => state.dispose());

  const bridge = createBridge({ ctx, state, agent: "worker" }, AGENT, prompts);
  const extension = recordExtension({ events: createEventBus() });
  await bridge.factory(extension.api);
  return { cwd, ctx, state, bridge, extension };
}

describe("subsession bridge", () => {
  it("answers the state lookup with the subsession's agent and the main session's id and mode", async () => {
    const { extension, state } = await setup();
    expect(() => extension.api.events.emit(STATE_EVENT, "not a callback")).not.toThrow();
    const child = getState(extension.api);
    expect(child.pid).toBe("parent-session");
    expect(child.getAgent()).toEqual({ ...AGENT, filePath: "" });
    expect(child.getMode()).toBe("assistant");
    await child.setMode("restricted");
    expect(state.getMode()).toBe("restricted");
    expect(child.getMode()).toBe("restricted");
  });

  it.each(["shutdown", "dispose"])("stops answering the state lookup on %s", async (method) => {
    const { extension, ctx } = await setup();
    if (method === "shutdown") await extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
    else getState(extension.api).dispose();
    expect(() => getState(extension.api)).toThrow("Session state is unavailable");
  });

  it.each(["grep", "find", "ls"])("blocks %s without an explicit path", async (toolName) => {
    const { extension, ctx } = await setup();
    for (const path of [undefined, null, 7, {}, ["file"]]) {
      const event = { type: "tool_call" as const, toolName, toolCallId: "call", input: { path } };
      expect(await extension.event("tool_call")(event, ctx)).toEqual({ block: true, reason: "Explicit path required for this tool" });
    }
    expect(await extension.event("tool_call")({ type: "tool_call", toolName, toolCallId: "call", input: { path: "." } }, ctx)).toBeUndefined();
  });

  it.each(["bash", "read", "write", "edit"])("leaves %s without a path to the tool's own schema", async (toolName) => {
    const { extension, ctx } = await setup();
    expect(await extension.event("tool_call")({ type: "tool_call", toolName, toolCallId: "call", input: { command: "pwd" } }, ctx)).toBeUndefined();
  });

  it("sets the working directory section of the system prompt", async () => {
    const { extension, ctx, cwd } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const sections: Record<string, string> = {};
    await extension.event("before_agent_start")({
      type: "before_agent_start", messageType: "user", prompt: "Task", systemPrompt: "",
      systemPromptOptions: { cwd, sections },
    } as unknown as BeforeAgentStartEvent, ctx);
    expect(sections.cwd).toBe(buildCwdSection(cwd));
  });
});

describe("subsession prompt queue", () => {
  function recordingQueue() {
    const calls: Array<PromptOptions & { answer(value: unknown): void }> = [];
    const queue: PromptQueue = {
      show: (_factory, options = {}) => new Promise((resolve) => {
        calls.push({ ...options, answer: (value) => resolve(value as never) });
      }),
      dispose() {},
    };
    return { queue, calls };
  }
  const factory: PromptFactory<string> = () => ({ render: () => [], invalidate() {} });

  it("answers the queue lookup only when the subsession has a queue, until shutdown", async () => {
    const { queue } = recordingQueue();
    const queued = await setup(queue);
    expect(findPromptQueue(queued.extension.api)).toBe(queue);
    await queued.extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, queued.ctx);
    expect(findPromptQueue(queued.extension.api)).toBeUndefined();
    expect(findPromptQueue((await setup()).extension.api)).toBeUndefined();
  });

  it("adds the label to every prompt and reports how many are open", async () => {
    const { queue, calls } = recordingQueue();
    const open: number[] = [];
    const view = viewPrompts(queue, "worker::test_task", (count) => { open.push(count); });

    const first = view.queue.show(factory);
    const second = view.queue.show(factory);
    expect(calls.map((call) => call.label)).toEqual(["worker::test_task", "worker::test_task"]);
    expect(open).toEqual([1, 2]);

    calls[1]!.answer("two");
    expect(await second).toBe("two");
    calls[0]!.answer("one");
    expect(await first).toBe("one");
    expect(open).toEqual([1, 2, 1, 0]);
  });

  it("aborts the signal of the open prompts on cancel and gives later prompts a new one", () => {
    const { queue, calls } = recordingQueue();
    const view = viewPrompts(queue, "worker::test_task", () => {});

    void view.queue.show(factory);
    void view.queue.show(factory);
    view.cancel();
    void view.queue.show(factory);

    expect(calls.map((call) => call.signal?.aborted)).toEqual([true, true, false]);
  });
});
