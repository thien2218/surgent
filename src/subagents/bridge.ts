import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { buildCwdSection } from "../agent/helpers.js";
import type { Agent, AgentMode } from "../agent/types.js";
import { STATE_EVENT, type AppState } from "../state.js";
import type { OpenRequest } from "./types.js";

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

export function createBridge(
  request: OpenRequest,
  agent: Agent,
): { name: string; factory: ExtensionFactory } {
  return {
    name: "subsession-bridge",
    factory(pi) {
      const unsubscribe = pi.events.on(STATE_EVENT, (reply) => {
        if (typeof reply !== "function") return;
        reply({
          pid: request.ctx.sessionManager.getSessionId(),
          getAgent: () => ({ ...agent, filePath: "" }),
          getMode: () => request.state.getMode(),
          setMode: (mode: AgentMode) => request.state.setMode(mode),
          dispose: () => unsubscribe(),
        } satisfies AppState);
      });
      pi.on("session_shutdown", () => unsubscribe());

      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.cwd = buildCwdSection(event.systemPromptOptions.cwd);
      });

      pi.on("tool_call", (event) => {
        const path = (event.input as { path?: unknown }).path;
        if (PATH_TOOLS.has(event.toolName) && typeof path !== "string") {
          return { block: true, reason: "Explicit path required in subsession" };
        }
      });
    },
  };
}
