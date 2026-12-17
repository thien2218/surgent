import {
  getSelectListTheme,
  type ContextUsage,
  type ExtensionUIContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeyId,
  type TUI,
} from "@earendil-works/pi-tui";
import { formatElapsed, formatLabel, formatTimer, truncate } from "./format.js";
import type { Activity, Entry, Panel, PanelAction, Subagent } from "./types.js";

export const SELECT_KEY: KeyId = "ctrl+alt+s";
export const TARGET_HINTS = "ctrl+d stop · esc back";

const TITLE = "subagents";
const LIST_HINTS = `${SELECT_KEY} select`;
const SELECT_HINTS = "↑↓ move · enter open · ctrl+d stop · esc back";
const ROW_LIMIT = 5;
const ENTRY_LIMIT = 5;
const LEAD = 2;
const MARGIN = "   ";
const INDENT = "     ";
const GAP = 4;
const NAME_WIDTH = 8;
const CONTEXT_WIDTH = 8;
const COST_WIDTH = 6;
const SEPARATOR = " · ";
const MILLION = 1_000_000;
const PROMPT = "❯";
const PROMPT_WIDTH = 2;
const NORMAL: Panel = { mode: "normal" };

type Color = Parameters<Theme["fg"]>[0];
type Dialog = (tui: TUI, theme: Theme) => Component;

function clip(line: string, width: number): string {
  return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
}

function align(text: string, width: number): string {
  return truncate(text, width).padStart(width);
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatWindow(tokens: number): string {
  if (tokens < MILLION) return `${Math.round(tokens / 1000)}K`;
  return `${Number((tokens / MILLION).toFixed(1))}M`;
}

function formatContext(context: ContextUsage | undefined): string {
  if (!context) return "0%";
  return `${Math.round(context.percent ?? 0)}%/${formatWindow(context.contextWindow)}`;
}

function colorContext(context: ContextUsage | undefined): Color {
  const percent = context?.percent ?? 0;
  if (percent > 90) return "error";
  return percent > 70 ? "warning" : "muted";
}

function formatCost(cost: number): string {
  for (let decimals = 3; decimals > 0; decimals -= 1) {
    const text = `$${cost.toFixed(decimals)}`;
    if (text.length <= COST_WIDTH) return text;
  }
  return `$${cost.toFixed(0)}`;
}

function settle(panel: Exclude<Panel, { mode: "normal" }>, name: string, names: string[]): Panel {
  const remaining = names.filter((item) => item !== name);
  if (remaining.length === 0) return NORMAL;
  if (panel.name !== name) return panel;
  if (panel.mode === "target") return NORMAL;
  return { mode: "selecting", name: remaining[names.indexOf(name)] ?? remaining[0]! };
}

function move(name: string, step: number, names: string[]): Panel {
  const index = names.indexOf(name);
  const next = index < 0 ? 0 : (index + step + names.length) % names.length;
  return { mode: "selecting", name: names[next]! };
}

export function reduce(panel: Panel, action: PanelAction, active: readonly Subagent[]): Panel {
  const names = active.map((subagent) => subagent.name);
  if (action.type === "toggle") {
    const first = names[0];
    return panel.mode === "normal" && first !== undefined
      ? { mode: "selecting", name: first }
      : NORMAL;
  }
  if (panel.mode === "normal") return panel;
  if (action.type === "idle") return settle(panel, action.name, names);
  if (action.type === "back") {
    return panel.mode === "target" ? { mode: "selecting", name: panel.name } : NORMAL;
  }
  if (panel.mode === "target") return panel;
  if (names.length === 0) return NORMAL;
  if (action.type === "open") {
    return names.includes(panel.name) ? { mode: "target", name: panel.name } : panel;
  }
  return move(panel.name, action.type === "up" ? -1 : 1, names);
}

export function claim(panel: Panel, key: string): PanelAction | "stop" | undefined {
  if (panel.mode === "normal") return undefined;
  if (matchesKey(key, SELECT_KEY)) return { type: "toggle" };
  if (matchesKey(key, "escape")) return { type: "back" };
  if (matchesKey(key, "ctrl+d")) return "stop";
  if (panel.mode === "target") return undefined;
  if (matchesKey(key, "up")) return { type: "up" };
  if (matchesKey(key, "down")) return { type: "down" };
  return matchesKey(key, "enter") ? { type: "open" } : undefined;
}

function renderHeader(title: string, hints: string, width: number, theme: Theme): string {
  const rule = (length: number) => theme.fg("borderMuted", "─".repeat(Math.max(0, length)));
  const start = `${rule(2)} ${title} `;
  const rest = width - visibleWidth(title) - 4;
  const fill = rest - visibleWidth(hints) - 4;
  if (fill < 1) return clip(`${start}${rule(rest)}`, width);
  return `${start}${rule(fill)} ${theme.fg("dim", hints)} ${rule(2)}`;
}

function renderValues(activity: Activity, now: number, theme: Theme): string {
  return [
    theme.fg(colorContext(activity.context), align(formatContext(activity.context), CONTEXT_WIDTH)),
    theme.fg("muted", align(formatCost(activity.cost), COST_WIDTH)),
    theme.fg("muted", formatTimer(now - activity.startedAt)),
  ].join(theme.fg("dim", SEPARATOR));
}

function renderIcon(activity: Activity, theme: Theme): string {
  return activity.state === "waiting" ? theme.fg("warning", "○") : theme.fg("accent", "●");
}

function renderRow(
  subagent: Subagent,
  marked: boolean,
  now: number,
  width: number,
  theme: Theme,
): string {
  const values = renderValues(subagent, now, theme);
  const room = Math.max(0, width - visibleWidth(MARGIN) - LEAD - GAP - visibleWidth(values) - 1);
  const label = truncate(formatLabel(subagent.agent, subagent.name), room);
  const gap = " ".repeat(room - visibleWidth(label) + GAP);
  const margin = marked ? ` ${theme.fg("accent", "▸")} ` : MARGIN;
  const name = theme.fg(marked ? "accent" : "text", label);
  return clip(`${margin}${renderIcon(subagent, theme)} ${name}${gap}${values} `, width);
}

export function renderList(
  subagents: readonly Subagent[],
  highlight: string | undefined,
  now: number,
  width: number,
  theme: Theme,
): string[] {
  const index = subagents.findIndex((subagent) => subagent.name === highlight);
  const selecting = highlight !== undefined;
  const last = Math.max(0, subagents.length - ROW_LIMIT);
  const first = Math.min(Math.max(0, index - 2), last);
  const shown = subagents.slice(first, first + ROW_LIMIT);
  const title = truncate(TITLE, Math.max(0, width - 4));
  const hints = selecting ? SELECT_HINTS : LIST_HINTS;
  const lines = [
    renderHeader(theme.fg("muted", title), hints, width, theme),
    ...shown.map((subagent) => renderRow(subagent, subagent.name === highlight, now, width, theme)),
  ];
  if (subagents.length > ROW_LIMIT) {
    const position = index < 0 ? shown.length : index + 1;
    const count = theme.fg("dim", `(${position}/${subagents.length})`);
    lines.push(clip(`${MARGIN}${count}`, width));
  }
  return lines;
}

function nameEntry(entry: Entry): string {
  return entry.kind === "call" ? entry.name : entry.kind;
}

function renderStatus(entry: Extract<Entry, { kind: "call" }>, now: number, theme: Theme): string {
  if (entry.status === "done") return theme.fg("success", "[✓]");
  if (entry.status === "error") return theme.fg("error", "[✗]");
  return theme.fg("accent", `[${formatElapsed(now - entry.startedAt)}]`);
}

function describeEntry(entry: Entry, now: number, room: number, theme: Theme): string {
  if (entry.kind !== "call") return theme.fg("text", truncate(flatten(entry.text), room));

  const status = renderStatus(entry, now, theme);
  const summary = truncate(entry.summary, room - visibleWidth(status) - 1);
  return summary ? `${theme.fg("toolOutput", summary)} ${status}` : status;
}

export function renderTarget(
  title: string,
  hints: string,
  activity: Activity,
  now: number,
  width: number,
  theme: Theme,
): string[] {
  const shown = activity.entries.slice(-ENTRY_LIMIT);
  const earlier = activity.entries.length - shown.length;
  const column = Math.max(NAME_WIDTH, ...shown.map((entry) => visibleWidth(nameEntry(entry))));
  const pad = (text: string) => " ".repeat(column - visibleWidth(text) + GAP);
  const room = Math.max(0, width - visibleWidth(INDENT) - column - GAP - 1);

  const heading = theme.bold(theme.fg("accent", truncate(title, Math.max(0, width - 4))));
  const state = theme.fg(activity.state === "waiting" ? "warning" : "accent", activity.state);
  const values = renderValues(activity, now, theme);
  const lines = [
    renderHeader(heading, hints, width, theme),
    `${MARGIN}${renderIcon(activity, theme)} ${state}${pad(activity.state)}${values}`,
  ];
  if (earlier > 0) {
    const noun = earlier === 1 ? "entry" : "entries";
    lines.push(`${INDENT}${theme.fg("dim", `… ${earlier} earlier ${noun}`)}`);
  }
  for (const entry of shown) {
    const name = nameEntry(entry);
    const color = entry.kind === "call" ? "toolTitle" : "muted";
    const detail = describeEntry(entry, now, room, theme);
    lines.push(`${INDENT}${theme.fg(color, name)}${pad(name)}${detail}`);
  }
  return lines.map((line) => clip(line, width));
}

function inset(width: number): number {
  return Math.min(PROMPT_WIDTH, Math.max(0, Math.floor((width - 1) / 2)));
}

function renderPrompt(width: number, theme: Theme): string {
  return truncateToWidth(`${theme.fg("accent", PROMPT)} `, inset(width), "");
}

function openDialog(ui: ExtensionUIContext, build: Dialog): () => void {
  let finish: (() => void) | undefined;
  let closed = false;
  const shown = ui.custom<void>((tui, theme, _keybindings, done) => {
    finish = () => done();
    if (closed) done();
    return build(tui, theme);
  });
  void shown.catch(() => undefined);
  return () => {
    closed = true;
    finish?.();
  };
}

export function showSelecting(
  ui: ExtensionUIContext,
  draft: string,
  onKey: (key: string) => void,
): () => void {
  return openDialog(ui, (tui, theme) => ({
    render(width) {
      const rule = theme.fg("borderMuted", "─".repeat(width));
      const padding = inset(width);
      const wrapped = wrapTextWithAnsi(draft, Math.max(1, width - padding * 2));
      const limit = Math.max(5, Math.floor(tui.terminal.rows * 0.3));
      const body = wrapped.slice(-limit).map((line, index) => {
        const lead = index === 0 ? renderPrompt(width, theme) : " ".repeat(padding);
        return `${lead}${theme.fg("dim", line)}`;
      });
      return [rule, ...body, rule];
    },
    handleInput: onKey,
    invalidate() {},
  }));
}

class TargetEditor extends Editor {
  constructor(
    tui: TUI,
    private readonly colors: Theme,
    private readonly onKey: (key: string) => boolean,
    onSend: (text: string) => void,
  ) {
    const borderColor = (text: string) => colors.fg("borderMuted", text);
    super(tui, { borderColor, selectList: getSelectListTheme() }, { paddingX: PROMPT_WIDTH });
    this.onSubmit = (text) => {
      if (text) onSend(text);
    };
  }

  override handleInput(data: string) {
    if (!this.onKey(data)) super.handleInput(data);
  }

  override render(width: number): string[] {
    const lines = super.render(width);
    const first = lines[1];
    if (first === undefined) return lines;
    lines[1] = `${renderPrompt(width, this.colors)}${first.slice(inset(width))}`;
    return lines;
  }
}

export function showTarget(
  ui: ExtensionUIContext,
  onKey: (key: string) => boolean,
  onSend: (text: string) => void,
): () => void {
  return openDialog(ui, (tui, theme) => new TargetEditor(tui, theme, onKey, onSend));
}
