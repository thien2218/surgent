import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  parseArgs,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { buildCwdSection, selectTools } from "../agent/helpers.js";
import type { Agent, AgentMode } from "../agent/types.js";
import optimizer from "../optimizer/index.js";
import permission from "../permission/index.js";
import questionnaire from "../questionnaire/index.js";
import redactor from "../redactor/index.js";
import { PROMPT_EVENT, type PromptQueue } from "../prompt.js";
import { STATE_EVENT, type AppState } from "../state.js";
import { getPiPath } from "../utils.js";
import webTools from "../web-tools/index.js";
import type { OpenRequest, PromptView, Store } from "./types.js";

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
        if (["grep", "find", "ls"].includes(event.toolName) && typeof path !== "string") {
          return { block: true, reason: "Explicit path required for this tool" };
        }
      });
    },
  };
}

async function openManager(request: OpenRequest, store: Store): Promise<SessionManager> {
  const cwd = request.ctx.cwd;
  if (!request.id) {
    const parentSession = request.ctx.sessionManager.getSessionFile();
    return SessionManager.create(cwd, getPiPath("subsessionsDir", cwd), { parentSession });
  }

  const file = await store.file(request.id);
  if (!file) throw new Error(`Subsession file not found: ${request.id}`);
  return SessionManager.open(file.path, file.dir, cwd);
}

function selectModel(request: OpenRequest, agent: Agent) {
  const modelId = agent.meta.model;
  if (!modelId) return request.ctx.model;

  const separator = modelId.indexOf("/");
  const model = request.ctx.modelRegistry.find(
    modelId.slice(0, separator),
    modelId.slice(separator + 1),
  );
  if (!model) throw new Error(`Unknown model "${modelId}" in agent config`);
  return model;
}

function orderExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  const rank = (path: string) => (path.startsWith("<inline:") ? 0 : 1);
  return {
    ...base,
    extensions: [...base.extensions].sort((first, second) => rank(first.path) - rank(second.path)),
  };
}

export async function createSession(
  request: OpenRequest,
  agent: Agent,
  store: Store,
  prompts?: PromptQueue,
): Promise<AgentSession> {
  const sessionManager = await openManager(request, store);
  const model = selectModel(request, agent);
  const inherited = request.id ? undefined : request.ctx.thinkingLevel;
  const { cwd } = request.ctx;
  const agentDir = getAgentDir();
  const launch = parseArgs(process.argv.slice(2));
  const settingsManager = SettingsManager.create(cwd, agentDir, {
    projectTrusted: request.ctx.isProjectTrusted(),
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: launch.noExtensions,
    additionalExtensionPaths: launch.extensions,
    extensionsOverride: orderExtensions,
    systemPromptOverride: () => agent.body,
    extensionFactories: [
      createBridge(request, agent, prompts),
      { name: "optimizer", factory: optimizer },
      { name: "permission", factory: permission },
      { name: "questionnaire", factory: questionnaire },
      { name: "redactor", factory: redactor },
      { name: "web-tools", factory: webTools },
    ],
  });

  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    model,
    thinkingLevel: agent.meta.thinking_level ?? inherited,
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  try {
    await session.bindExtensions({
      mode: "print",
      uiContext: request.ctx.hasUI ? request.ctx.ui : undefined,
    });
  } catch (error) {
    session.dispose();
    throw error;
  }

  const available = session.getAllTools().map((tool) => tool.name);
  session.setActiveToolsByName(selectTools(agent.meta.tools ?? available));
  return session;
}
