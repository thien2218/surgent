import {
  defineTool,
  type AgentToolResult,
  type ExtensionAPI,
  type KeybindingHints,
  type MessageRenderer,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { getState } from "../state.js";
import { renderCallText, renderResultText } from "../utils.js";
import { describeOutcome } from "./delivery.js";
import { describeError, formatLabel, truncate } from "./format.js";
import type { Member, Outcome, Runtime, Task } from "./types.js";

const DESCRIPTION = [
  "Start or resume background subagents, one per task, or list them. Results arrive later in one message.",
  "Use as few subagents as possible, but enough that each task stays small enough for one subagent to handle effectively.",
].join("\n");
const OUTCOME_COLORS = { done: "success", error: "error", aborted: "warning" } as const;

interface TasksArgs {
  tasks?: Partial<Task>[];
  list?: boolean;
}

interface SteerArgs {
  name?: string;
  message?: string;
  stop?: boolean;
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function renderTasksCall(args: TasksArgs, theme: Theme, isPartial: boolean): Component {
  const title = theme.fg("toolTitle", "subagents");
  const tasks = Array.isArray(args.tasks) ? args.tasks.filter(Boolean) : undefined;
  if (!tasks) {
    return renderCallText(args.list ? `${title} ${theme.fg("muted", "list")}` : title, isPartial);
  }

  const container = new Container();
  container.addChild({
    render(width: number) {
      const count = `${tasks.length} task${tasks.length === 1 ? "" : "s"}`;
      const rows = tasks.map((task) => {
        const label = formatLabel(task.agent ?? "resume", task.name ?? "");
        const brief = truncate(flatten(task.task ?? ""), Math.max(1, width - label.length - 5));
        return `  ${theme.fg("accent", label)} ${theme.fg("dim", `"${brief}"`)}`;
      });
      return [`${title} ${theme.fg("muted", count)}`, ...rows];
    },
    invalidate() {},
  });
  if (!isPartial) container.addChild(new Spacer(1));
  return container;
}

function renderSteerCall(args: SteerArgs, theme: Theme, isPartial: boolean): Component {
  const container = new Container();
  container.addChild({
    render(width: number) {
      const head = `steer ${args.name ?? ""}${args.stop ? " stop" : ""}`;
      const parts = [theme.fg("toolTitle", "steer"), theme.fg("accent", args.name ?? "")];
      if (args.stop) parts.push(theme.fg("warning", "stop"));
      if (args.message) {
        const message = truncate(flatten(args.message), Math.max(1, width - head.length - 3));
        parts.push(theme.fg("dim", `"${message}"`));
      }
      return [parts.join(" ")];
    },
    invalidate() {},
  });
  if (!isPartial) container.addChild(new Spacer(1));
  return container;
}

function renderToolResult(
  result: AgentToolResult<unknown>,
  expanded: boolean,
  theme: Theme,
  keyHint: KeybindingHints["keyHint"],
): Component {
  const output = result.content[0];
  return renderResultText(output?.type === "text" ? output.text : "", theme, expanded, keyHint);
}

function readText(content: Parameters<MessageRenderer>[0]["content"]): string {
  if (typeof content === "string") return content;
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

export const renderSteer: MessageRenderer = (message, options, theme) => {
  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(new Text(readText(message.content), 0, 0));
  return box;
};

export const renderGroup: MessageRenderer<Omit<Member, "output">[]> = (message, options, theme) => {
  const content = readText(message.content);
  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  if (options.expanded) {
    box.addChild(new Text(content, 0, 0));
    return box;
  }

  const members = Array.isArray(message.details) ? message.details : [];
  const rows = members.map((member) => {
    const color = OUTCOME_COLORS[member.outcome as Outcome] ?? "muted";
    const label = formatLabel(member.agent, member.name);
    return `  ${theme.fg("text", label)} ${theme.fg(color, describeOutcome(member))}`;
  });
  const hint = options.keyHint("app.tools.expand", "to expand");
  const title = `${theme.bold(`Subagents finished (${members.length})`)} (${hint})`;
  box.addChild(new Text([title, ...rows].join("\n"), 0, 0));
  return box;
};

function reply(text: string) {
  return { content: [{ type: "text" as const, text }], details: null };
}

export function createTools(pi: ExtensionAPI, runtime: () => Runtime) {
  const subagents = defineTool({
    name: "subagents",
    label: "Subagents",
    exposure: "model-only",
    description: DESCRIPTION,
    parameters: Type.Object({
      tasks: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String({
              description:
                "snake_case, at most 6 words. New name starts a subagent; existing name resumes it",
            }),
            agent: Type.Optional(
              Type.String({
                description: "Agent profile name. Required for a new name; omit when resuming",
              }),
            ),
            task: Type.String({ description: "Self-contained task brief" }),
          }),
          { description: "Tasks to start or resume together" },
        ),
      ),
      list: Type.Optional(
        Type.Boolean({ description: "Pass true alone to list subagents and their state" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { pool } = runtime();
      const host = { ctx, state: getState(pi) };
      const listing = params.list === true;
      if (params.list === false || listing === (params.tasks !== undefined)) {
        throw new Error("tasks or list required, not both");
      }

      if (!params.tasks) {
        const listed = await pool.roster(host);
        const lines = listed.map((item) => `${formatLabel(item.agent, item.name)} ${item.state}`);
        return reply(lines.join("\n") || "No subagents.");
      }

      await pool.start(params.tasks, host);
      const count = params.tasks.length;
      return reply(`Started ${count} subagent${count === 1 ? "" : "s"}.`);
    },
    renderCall: (args, theme, { isPartial }) => renderTasksCall(args, theme, isPartial),
    renderResult: (result, { expanded }, theme, ctx) =>
      renderToolResult(result, expanded, theme, ctx.keyHint),
  });

  const steer = defineTool({
    name: "steer",
    label: "Steer",
    exposure: "model-only",
    description:
      "Steer, stop, or interrupt one active subagent: message redirects it after its current tool calls, stop ends it, both interrupt it now and continue with the message.",
    parameters: Type.Object({
      name: Type.String({ description: "Name of an active subagent" }),
      message: Type.Optional(Type.String({ description: "Message for the subagent" })),
      stop: Type.Optional(Type.Boolean({ description: "Abort what the subagent is doing" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { pool } = runtime();
      const { name } = params;
      const message = params.message?.trim() ? params.message : undefined;
      if (!message && params.stop !== true) throw new Error("message or stop required");

      const listed = (await pool.roster({ ctx, state: getState(pi) })).find(
        (item) => item.name === name,
      );
      if (!listed) throw new Error("name: unknown subagent");
      if (listed.state === "idle") throw new Error("name: subagent is idle");

      if (!message) {
        pool.stop(name, "agent");
        return reply(`Stopped ${name}.`);
      }
      try {
        if (params.stop) pool.interrupt(name, message);
        else await pool.steer(name, message);
      } catch (error) {
        const active = pool.list().some((item) => item.name === name);
        throw new Error(active ? `message: ${describeError(error)}` : "name: subagent is idle");
      }
      return reply(`${params.stop ? "Interrupted" : "Steered"} ${name}.`);
    },
    renderCall: (args, theme, { isPartial }) => renderSteerCall(args, theme, isPartial),
    renderResult: (result, { expanded }, theme, ctx) =>
      renderToolResult(result, expanded, theme, ctx.keyHint),
  });

  return [subagents, steer] as const;
}
