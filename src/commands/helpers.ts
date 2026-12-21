import { readdir, unlink, writeFile } from "node:fs/promises";
import {
  convertToLlm,
  serializeConversation,
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { findPromptQueue } from "../prompt.js";
import { getState } from "../state.js";
import { describeError } from "../subagents/format.js";
import { createStore } from "../subagents/store.js";
import { openSubsession } from "../subagents/subsession.js";
import type { RunResult, Store, Subsession } from "../subagents/types.js";
import { ExtendedSelectList, type SelectEntry } from "../ui/components/extended-select-list.js";
import { getPiPath, isMissingFileError, isUuidv7, openInEditor } from "../utils.js";
import { showPlanUi, showRun } from "./render.js";
import type { CommandInput } from "./types.js";

async function savePlanOutput(
  ctx: ExtensionCommandContext,
  id: string,
  output: string,
): Promise<string | null> {
  const outputPath = getPiPath("plans", ctx.cwd, `${id}.md`);
  try {
    await writeFile(outputPath, `${output.trimEnd()}\n`, "utf8");
    return outputPath;
  } catch (error) {
    ctx.ui.notify(`Failed to save plan: ${describeError(error)}`, "error");
    return null;
  }
}

async function discardPlan(
  ctx: ExtensionCommandContext,
  store: Store,
  id: string,
  outputPath: string | null,
) {
  if (outputPath) {
    try {
      await unlink(outputPath);
    } catch (error) {
      if (!isMissingFileError(error)) {
        ctx.ui.notify(`Failed to delete plan file ${outputPath}`, "error");
      }
    }
  }
  store.remove(id).catch(() => undefined);
}

function forwardPlan(pi: ExtensionAPI, ctx: ExtensionCommandContext, output: string): boolean {
  const normalizedOutput = output.trim();
  if (!normalizedOutput) {
    ctx.ui.notify("No plan to forward", "warning");
    return false;
  }
  try {
    pi.sendUserMessage(normalizedOutput);
  } catch {
    ctx.ui.notify("Failed to forward plan", "error");
    return false;
  }
  return true;
}

async function getPlanPreviews(
  store: Store,
  cwd: string,
  sessionId: string,
): Promise<SelectEntry<{ subsessionId: string }>[]> {
  const [records, files] = await Promise.all([
    store.list(),
    readdir(getPiPath("plans", cwd), { withFileTypes: true }).catch((error) => {
      if (isMissingFileError(error)) return [];
      throw error;
    }),
  ]);
  const plans = new Set(files.filter((file) => file.isFile()).map((file) => file.name));

  return [...records]
    .filter(([id, record]) => record.pid === sessionId && plans.has(`${id}.md`))
    .map(([id, record]) => ({ value: id, label: record.name, data: { subsessionId: id } }))
    .sort((left, right) => (left.label < right.label ? -1 : 1));
}

async function pickPlanId(ctx: ExtensionCommandContext, store: Store): Promise<string | null> {
  const previews = await getPlanPreviews(store, ctx.cwd, ctx.sessionManager.getSessionId());
  if (previews.length === 0) {
    ctx.ui.notify("No stored plan sessions", "warning");
    return null;
  }

  return ctx.ui.custom<string | null>((_tui, theme, _keybindings, done) => {
    const selectList = new ExtendedSelectList<{ subsessionId: string }>(theme, {
      title: "Open planning session",
      items: previews,
      maxVisibleRows: 12,
    });

    selectList.onCancel = () => done(null);
    selectList.onSelect = (item) => done(item.data?.subsessionId ?? null);
    selectList.onDelete = (item) => {
      const subsessionId = item.data?.subsessionId;
      if (!subsessionId) return;
      store
        .remove(subsessionId)
        .then(() => ctx.ui.notify("Deleted plan session", "info"))
        .catch(() => ctx.ui.notify("Failed to delete plan session", "error"));
    };

    return selectList;
  });
}

async function loadOutput(ctx: ExtensionCommandContext, store: Store, id: string): Promise<string> {
  try {
    const file = await store.file(id);
    if (!file) return "";

    const entries = SessionManager.open(file.path, file.dir, ctx.cwd).getBranch();
    const texts = entries.flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "assistant") return [];
      return entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    });
    return texts.at(-1) ?? "";
  } catch {
    return "";
  }
}

function buildPrompt(ctx: ExtensionCommandContext, request: string): string {
  const messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages).map(
    (message) => {
      if (message.role !== "assistant") return message;
      return { ...message, content: message.content.filter((part) => part.type !== "thinking") };
    },
  );
  const context = serializeConversation(messages);
  const prefix = context
    ? `Conversation context (background):\n${context}\n\nUse this discussion to inform the plan. Distinguish confirmed requirements from suggestions and rejected options. The latest planning request controls scope.\n\nPlanning request:\n`
    : "";
  return `${prefix}${request}`;
}

async function runPlanner(
  ctx: ExtensionCommandContext,
  subsession: Subsession,
  input: string,
): Promise<RunResult> {
  const result = await showRun(ctx, "planner", subsession, input);
  if (result.outcome === "aborted") {
    ctx.ui.notify(`Plan stopped. Resume with '/plan ${subsession.id}'`, "info");
  } else if (result.outcome === "error") {
    ctx.ui.notify(result.output, "error");
  }
  return result;
}

export async function openRun(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  store: Store,
  agent: string,
  id?: string,
): Promise<Subsession | null> {
  try {
    const request = { ctx, state: getState(pi), agent, id, prompts: findPromptQueue(pi) };
    return await openSubsession(request, store);
  } catch (error) {
    ctx.ui.notify(describeError(error), "error");
    return null;
  }
}

export async function runPlanLoop(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  store: Store,
  subsession: Subsession,
  initial: string,
) {
  let output = initial;
  while (true) {
    const outputPath = await savePlanOutput(ctx, subsession.id, output);
    const action = await showPlanUi(ctx, output, outputPath);

    if (action.kind === "save") {
      if (!outputPath) continue;
      ctx.ui.notify(`Plan saved to ${outputPath}. Resume with '/plan ${subsession.id}'`, "info");
      return;
    }
    if (action.kind === "discard") {
      discardPlan(ctx, store, subsession.id, outputPath);
      return;
    }
    if (action.kind === "open") {
      if (outputPath) await openInEditor(ctx, outputPath);
    } else if (action.kind === "forward") {
      if (forwardPlan(pi, ctx, output)) {
        discardPlan(ctx, store, subsession.id, outputPath);
        return;
      }
    } else {
      const result = await runPlanner(ctx, subsession, action.feedback);
      if (result.outcome === "aborted") return;
      if (result.outcome === "done") output = result.output;
    }
  }
}

export async function runPlan(pi: ExtensionAPI, ctx: ExtensionCommandContext, input: CommandInput) {
  const store = createStore(ctx.cwd);
  let id = input.kind === "resume" ? input.subsessionId : undefined;
  if (input.kind === "list") {
    const selected = await pickPlanId(ctx, store);
    if (!selected) return;
    id = selected;
  }

  const subsession = await openRun(pi, ctx, store, "planner", id);
  if (!subsession) return;
  try {
    let output: string;
    if (input.kind === "prompt") {
      const result = await runPlanner(ctx, subsession, buildPrompt(ctx, input.prompt));
      if (result.outcome !== "done") return;
      output = result.output;
    } else {
      output = await loadOutput(ctx, store, subsession.id);
    }
    await runPlanLoop(pi, ctx, store, subsession, output);
  } finally {
    await subsession.dispose();
  }
}

export async function getPlanCompletions(cwd: string, sessionId: string, prefix: string) {
  const normalized = prefix.trim().toLowerCase();
  const items = (await getPlanPreviews(createStore(cwd), cwd, sessionId)).filter(
    ({ value, label }) => value.startsWith(normalized) || label.toLowerCase().includes(normalized),
  );
  return items.length > 0 ? items : null;
}

export function parseCommandInput(args: string): CommandInput {
  const normalized = args.trim();
  if (!normalized) {
    return { kind: "list" };
  }
  if (isUuidv7(normalized)) {
    return { kind: "resume", subsessionId: normalized };
  }
  return { kind: "prompt", prompt: normalized };
}
