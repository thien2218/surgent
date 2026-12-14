import { createEventBus, type BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildCwdSection } from "../../../src/agent/helpers.js";
import type { Agent } from "../../../src/agent/types.js";
import { createState, getState, STATE_EVENT } from "../../../src/state.js";
import { createBridge } from "../../../src/subagents/bridge.js";
import { agentWorkspace } from "../../helpers/agent.js";
import { commandContext } from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";

const AGENT: Agent = {
  name: "worker", body: "Worker instructions", filePath: "/agents/worker.md",
  meta: { description: "Test worker", tools: ["read"] },
};

async function setup() {
  const { cwd } = await agentWorkspace();
  const { ctx } = commandContext(cwd);
  const parent = recordExtension({ events: createEventBus() });
  const state = createState(parent.api, {
    name: "assistant", body: "Parent instructions", meta: { description: "Parent" }, filePath: "",
  }, "assistant");
  onTestFinished(() => state.dispose());

  const bridge = createBridge({ ctx, state, agent: "worker" }, AGENT);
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

  it.each(["read", "write", "edit", "grep", "find", "ls"])("blocks %s without an explicit path", async (toolName) => {
    const { extension, ctx } = await setup();
    for (const path of [undefined, null, 7, {}, ["file"]]) {
      const event = { type: "tool_call" as const, toolName, toolCallId: "call", input: { path } };
      expect(await extension.event("tool_call")(event, ctx)).toEqual({ block: true, reason: "Explicit path required in subsession" });
    }
    expect(await extension.event("tool_call")({ type: "tool_call", toolName, toolCallId: "call", input: { path: "." } }, ctx)).toBeUndefined();
  });

  it("does not require a path for other tools", async () => {
    const { extension, ctx } = await setup();
    expect(await extension.event("tool_call")({ type: "tool_call", toolName: "bash", toolCallId: "call", input: { command: "pwd" } }, ctx)).toBeUndefined();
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
