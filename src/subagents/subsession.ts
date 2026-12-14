import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { loadAgents } from "../agent/storage.js";
import { viewPrompts } from "./bridge.js";
import { formatLabel, summarize } from "./format.js";
import { createSession } from "./sdk.js";
import type {
  OpenRequest,
  Outcome,
  RunEvent,
  RunResult,
  Store,
  StoreRecord,
  Subsession,
  Usage,
} from "./types.js";

const HEADING_PATTERN = /^\s*#\s+(.+?)\s*$/m;
const DEFAULT_NAME_PATTERN = /^untitled_\d{14}$/;
const NAME_WORDS = 6;

function createDefaultName(): string {
  const now = new Date();
  const parts = [
    now.getMonth() + 1,
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
  ].map((part) => String(part).padStart(2, "0"));
  return `untitled_${now.getFullYear()}${parts.join("")}`;
}

function deriveName(output: string): string | undefined {
  const heading = output.match(HEADING_PATTERN)?.[1];
  if (!heading) return;

  const separator = heading.indexOf(":");
  const title = separator >= 0 ? heading.slice(separator + 1) : heading;
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, NAME_WORDS);
  if (words.length > 0) return words.join("_");
}

function readUsage(event: AgentSessionEvent): Usage | undefined {
  if (event.type === "compaction_end") {
    const usage = event.result?.usage;
    return usage && { input: 0, output: 0, cost: usage.cost.total };
  }
  if (event.type !== "message_end") return;

  const message = event.message;
  if (message.role === "assistant") {
    return {
      input: message.usage.input,
      output: message.usage.output,
      cost: message.usage.cost.total,
    };
  }
  if (message.role === "toolResult" && message.usage) {
    return { input: 0, output: 0, cost: message.usage.cost.total };
  }
}

function addUsage(total: Usage, spent: Usage): void {
  total.input += spent.input;
  total.output += spent.output;
  total.cost += spent.cost;
}

function settle(aborted: boolean, failure: string | undefined): Outcome {
  if (aborted) return "aborted";
  return failure === undefined ? "done" : "error";
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text || "Subsession failed";
}

export async function openSubsession(request: OpenRequest, store: Store): Promise<Subsession> {
  const pid = request.ctx.sessionManager.getSessionId();
  const existing = request.id ? await store.find(request.id) : undefined;
  if (request.id && existing?.pid !== pid) {
    throw new Error(`Subsession not found: ${request.id}`);
  }

  const [agent] = await loadAgents(request.ctx.cwd, existing?.agent ?? request.agent);
  const record: StoreRecord = existing ?? {
    agent: agent.name,
    pid,
    by: request.name ? "agent" : "user",
    name: request.name ?? createDefaultName(),
    usage: { input: 0, output: 0, cost: 0 },
  };

  const listeners = new Set<(event: RunEvent) => void>();
  let active: { aborted: boolean } | undefined;
  let closing: Promise<void> | undefined;

  const emit = (event: RunEvent) => {
    for (const listener of listeners) listener(event);
  };

  const label = formatLabel(record.agent, record.by === "agent" ? record.name : undefined);
  const view =
    request.prompts &&
    viewPrompts(request.prompts, label, (open) => emit({ type: "prompts", open }));
  const session = await createSession(request, agent, store, view?.queue);

  const reportUsage = () => {
    emit({ type: "usage", cost: record.usage.cost, context: session.getContextUsage() });
  };
  const takeQueued = () => {
    const queued = session.clearQueue();
    return [...queued.steering, ...queued.followUp].join("\n\n");
  };
  const dispose = () => {
    closing ??= (async () => {
      view?.cancel();
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    })();
    return closing;
  };

  try {
    await store.save(session.sessionId, record);
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }

  return {
    id: session.sessionId,
    async run(input) {
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      if (active) return { outcome: "error", output: "Subsession is already running", usage };

      const current = { aborted: false };
      active = current;
      let output = "";
      let failure: string | undefined;
      let stopped = false;

      const unsubscribe = session.subscribe((event) => {
        if (event.type === "agent_start" && current.aborted) {
          void session.abort().catch(() => undefined);
        }
        if (event.type === "tool_execution_start" && !event.parentToolCallId) {
          const summary = summarize(event.args);
          emit({ type: "tool_start", id: event.toolCallId, name: event.toolName, summary });
        }
        if (event.type === "tool_execution_end" && !event.parentToolCallId) {
          emit({ type: "tool_end", id: event.toolCallId, error: event.isError });
        }

        const spent = readUsage(event);
        if (spent) {
          addUsage(usage, spent);
          addUsage(record.usage, spent);
        }
        if (event.type !== "message_end" || event.message.role !== "assistant") return;

        const message = event.message;
        stopped = message.stopReason === "aborted";
        failure =
          message.stopReason === "error" ? message.errorMessage || "Subsession failed" : undefined;
        for (const part of message.content) {
          if (part.type === "text" && part.text.trim()) output = part.text;
        }
        reportUsage();
      });

      reportUsage();
      try {
        await session.prompt(input);
        for (let queued = takeQueued(); queued && !current.aborted; queued = takeQueued()) {
          await session.prompt(queued, { expandPromptTemplates: false });
        }
      } catch (error) {
        failure = describeError(error);
      } finally {
        session.clearQueue();
        unsubscribe();
        active = undefined;
      }

      const outcome = settle(current.aborted || stopped, failure);
      if (outcome === "done" && record.by === "user" && DEFAULT_NAME_PATTERN.test(record.name)) {
        record.name = deriveName(output) ?? record.name;
      }
      try {
        await store.save(session.sessionId, record);
      } catch (error) {
        if (outcome === "done") return { outcome: "error", output: describeError(error), usage };
      }
      return { outcome, output: outcome === "error" ? (failure ?? output) : output, usage };
    },
    async steer(message) {
      if (!active) throw new Error("Subsession is not running");
      await session.steer(message);
      if (active) return;

      session.clearQueue();
      throw new Error("Subsession is not running");
    },
    async abort() {
      if (!active) return;
      active.aborted = true;
      view?.cancel();
      await session.abort().catch(() => undefined);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose,
  };
}
