import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { buildCwdSection } from "../agent/helpers.js";
import type { Agent, AgentMode } from "../agent/types.js";
import { PROMPT_EVENT, type PromptQueue } from "../prompt.js";
import { STATE_EVENT, type AppState } from "../state.js";
import type { OpenRequest } from "./types.js";

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

export interface PromptView {
  queue: PromptQueue;
  cancel(): void;
}

export function viewPrompts(
  prompts: PromptQueue,
  label: string,
  report: (open: number) => void,
): PromptView {
  let controller = new AbortController();
  let open = 0;

  return {
    queue: {
      async show(factory) {
        open += 1;
        report(open);
        try {
          return await prompts.show(factory, { label, signal: controller.signal });
        } finally {
          open -= 1;
          report(open);
        }
      },
      dispose() {},
    },
    cancel() {
      controller.abort();
      controller = new AbortController();
    },
  };
}

export function createBridge(
  request: OpenRequest,
  agent: Agent,
  prompts?: PromptQueue,
): { name: string; factory: ExtensionFactory } {
  return {
    name: "subsession-bridge",
    factory(pi) {
      const unlisten = pi.events.on(PROMPT_EVENT, (reply) => {
        if (prompts && typeof reply === "function") reply(prompts);
      });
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
      pi.on("session_shutdown", () => {
        unsubscribe();
        unlisten();
      });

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
