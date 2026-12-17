import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
  type FauxResponseStep,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  ModelRegistry,
  ModelRuntime,
  type AgentSession,
  type ExtensionAPI,
  type MessageRenderer,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished, vi, type Mock } from "vitest";
import type { AgentMode } from "../../src/agent/types.js";
import { createState } from "../../src/state.js";
import { register } from "../../src/subagents/index.js";
import { createStore } from "../../src/subagents/store.js";
import type { OpenRequest } from "../../src/subagents/types.js";
import { agentWorkspace } from "./agent.js";
import { commandContext } from "./commands.js";
import { recordExtension } from "./extension.js";

export interface SetupOptions {
  mode?: AgentMode;
  hasUI?: boolean;
  runMode?: ExtensionToolContext["mode"];
  api?: Partial<ExtensionAPI>;
}

export async function subagentsSetup(options: SetupOptions = {}) {
  const { mode = "yolo", hasUI = false, runMode = "tui", api = {} } = options;
  const workspace = await agentWorkspace();
  await writeFile(
    join(workspace.local, "worker.md"),
    "---\ndescription: Test worker\ntools: [read]\n---\nWorker instructions\n",
  );
  const extension = recordExtension({ events: createEventBus(), ...api });
  const state = createState(extension.api, {
    name: "assistant", body: "Parent instructions", meta: { description: "Parent" }, filePath: "",
  }, mode);
  onTestFinished(() => state.dispose());

  const faux = fauxProvider({
    models: [
      { id: "faux-model", reasoning: true, contextWindow: 10_000 },
      { id: "faux-other", reasoning: true, contextWindow: 10_000 },
    ],
  });
  const runtime = await ModelRuntime.create({
    authPath: join(workspace.global, "..", "auth.json"), modelsPath: null, refreshOnCreate: false,
  });
  runtime.registerNativeProvider(faux.provider);

  const context = commandContext(workspace.cwd);
  const ui = Object.assign(context.ui, { getEditorText: vi.fn<() => string>(() => "") });
  const ctx = {
    ...context.ctx, hasUI, mode: runMode, model: faux.getModel(), modelRegistry: new ModelRegistry(runtime),
  } as unknown as ExtensionToolContext;
  const request: OpenRequest = { ctx, state, agent: "worker", name: "test_task" };
  const store = createStore(workspace.cwd);
  return { ...workspace, extension, state, ctx, ui, tui: context.tui, faux, runtime, request, store };
}

export async function fauxSessions(runtime: ModelRuntime) {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>("@earendil-works/pi-coding-agent");
  const created: { sessions: AgentSession[]; prepare?: (session: AgentSession) => void } = { sessions: [] };
  vi.mocked(createAgentSession).mockImplementation(async (options) => {
    const result = await actual.createAgentSession({ ...options, modelRuntime: runtime });
    created.sessions.push(result.session);
    created.prepare?.(result.session);
    return result;
  });
  return created;
}

export function priceResponses(created: Awaited<ReturnType<typeof fauxSessions>>, cost: number) {
  created.prepare = (session) => {
    session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") event.message.usage.cost.total = cost;
    });
  };
}

export function holdResponse(text = "partial answer") {
  const started = Promise.withResolvers<void>();
  const response: FauxResponseFactory = (_context, options) => new Promise((resolve) => {
    const signal = options?.signal;
    if (!signal) throw new Error("Held response needs an abort signal");
    const finish = () => resolve(fauxAssistantMessage(text, { stopReason: "aborted" }));
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
    started.resolve();
  });
  return { started: started.promise, response };
}

export function userTexts(context: TranscriptContext): string[] {
  return context.messages.flatMap((message) => {
    if (message.role !== "user") return [];
    if (typeof message.content === "string") return [message.content];
    return [message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")];
  });
}

export function routeResponses(
  faux: Awaited<ReturnType<typeof subagentsSetup>>["faux"],
  routes: Record<string, FauxResponseStep[]>,
) {
  const route: FauxResponseFactory = async (context, options, state, model) => {
    const task = userTexts(context)[0] ?? "";
    const step = routes[task]?.shift();
    if (!step) throw new Error(`No response for task: ${task}`);
    return typeof step === "function" ? step(context, options, state, model) : step;
  };
  const total = Object.values(routes).reduce((sum, steps) => sum + steps.length, 0);
  faux.setResponses(Array.from({ length: total }, () => route));
}

interface SentMessage {
  customType: string;
  content: unknown;
  display: boolean;
  details?: unknown;
}

interface SendOptions {
  triggerTurn?: boolean;
  deliverAs?: string;
}

export async function registerSetup(options: SetupOptions = {}) {
  const sendMessage: Mock<(message: SentMessage, options?: SendOptions) => void> = vi.fn();
  const registerMessageRenderer: Mock<(type: string, renderer: MessageRenderer) => void> = vi.fn();
  const api = { sendMessage, registerMessageRenderer } as unknown as Partial<ExtensionAPI>;
  const fixture = await subagentsSetup({ ...options, api });
  const created = await fauxSessions(fixture.runtime);
  register(fixture.extension.api);
  const { extension, ctx } = fixture;
  await extension.event("session_start")({ type: "session_start", reason: "startup" }, ctx);
  const shutdown = async () => {
    await extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
  };
  onTestFinished(shutdown);

  const call = async (name: "subagents" | "steer", params: Record<string, unknown>): Promise<string> => {
    const result = await extension.tool(name).execute("call", params, undefined, undefined, ctx);
    const output = result.content[0];
    return output?.type === "text" ? output.text : "";
  };
  const delivered = (): unknown[] => sendMessage.mock.calls.map(([message]) => message.content);
  return { ...fixture, created, sendMessage, registerMessageRenderer, shutdown, call, delivered };
}
