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

const MARGIN = "   ";
const INDENT = "     ";
const ROW_LIMIT = 5;
const GAP = 4;

function formatWindow(tokens: number): string {
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}K`;
  return `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

function formatContext(context: ContextUsage | undefined): string {
  if (!context) return "0%";
  return `${Math.round(context.percent ?? 0)}%/${formatWindow(context.contextWindow)}`;
}

function colorContext(context: ContextUsage | undefined) {
  const percent = context?.percent ?? 0;
  if (percent > 90) return "error";
  return percent > 70 ? "warning" : "muted";
}

function formatCost(cost: number): string {
  for (let decimals = 3; decimals > 0; decimals -= 1) {
    const text = `$${cost.toFixed(decimals)}`;
    if (text.length <= 6) return text;
  }
  return `$${cost.toFixed(0)}`;
}

export function reduce(panel: Panel, action: PanelAction, active: readonly Subagent[]): Panel {
  const names = active.map((subagent) => subagent.name);

  if (action.type === "toggle") {
    const first = names[0];
    return panel.mode === "normal" && first !== undefined
      ? { mode: "selecting", name: first }
      : { mode: "normal" };
  }
  if (panel.mode === "normal") return panel;
  if (action.type === "idle") {
    const remaining = names.filter((item) => item !== action.name);
    if (remaining.length === 0) return { mode: "normal" };
    if (panel.name !== action.name) return panel;
    if (panel.mode === "target") return { mode: "normal" };
    return { mode: "selecting", name: remaining[names.indexOf(action.name)] ?? remaining[0]! };
  }
  if (action.type === "back") {
    return panel.mode === "target" ? { mode: "selecting", name: panel.name } : { mode: "normal" };
  }
  if (panel.mode === "target") return panel;
  if (names.length === 0) return { mode: "normal" };
  if (action.type === "open") {
    return names.includes(panel.name) ? { mode: "target", name: panel.name } : panel;
  }

  const index = names.indexOf(panel.name);
  const step = action.type === "up" ? -1 : 1;
  const next = index < 0 ? 0 : (index + step + names.length) % names.length;
  return { mode: "selecting", name: names[next]! };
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
  if (fill < 1) return truncateToWidth(`${start}${rule(rest)}`, width, "");
  return `${start}${rule(fill)} ${theme.fg("dim", hints)} ${rule(2)}`;
}

function renderValues(activity: Activity, now: number, theme: Theme): string {
  return [
    theme.fg(
      colorContext(activity.context),
      truncate(formatContext(activity.context), 8).padStart(8),
    ),
    theme.fg("muted", truncate(formatCost(activity.cost), 6).padStart(6)),
    theme.fg("muted", formatTimer(now - activity.startedAt)),
  ].join(theme.fg("dim", " · "));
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
  const room = Math.max(0, width - visibleWidth(MARGIN) - GAP - visibleWidth(values) - 3);
  const label = truncate(formatLabel(subagent.agent, subagent.name), room);
  const gap = " ".repeat(room - visibleWidth(label) + GAP);
  const margin = marked ? ` ${theme.fg("accent", "▸")} ` : MARGIN;
  const name = theme.fg(marked ? "accent" : "text", label);
  const row = `${margin}${renderIcon(subagent, theme)} ${name}${gap}${values} `;
  return truncateToWidth(row, width, "");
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
  const title = truncate("subagents", Math.max(0, width - 4));
  const hints = selecting
    ? "↑↓ move · enter open · ctrl+d stop · esc back"
    : `${SELECT_KEY} select`;
  const lines = [
    renderHeader(theme.fg("muted", title), hints, width, theme),
    ...shown.map((subagent) => renderRow(subagent, subagent.name === highlight, now, width, theme)),
  ];

  if (subagents.length > ROW_LIMIT) {
    const position = index < 0 ? shown.length : index + 1;
    const count = theme.fg("dim", `(${position}/${subagents.length})`);
    lines.push(truncateToWidth(`${MARGIN}${count}`, width, ""));
  }

  return lines;
}

function describeEntry(entry: Entry, now: number, room: number, theme: Theme): string {
  if (entry.kind !== "call") {
    return theme.fg("text", truncate(entry.text.replace(/\s+/g, " ").trim(), room));
  }

  let status: string;
  if (entry.status === "done") {
    status = theme.fg("success", "[✓]");
  } else if (entry.status === "error") {
    status = theme.fg("error", "[✗]");
  } else {
    status = theme.fg("accent", `[${formatElapsed(now - entry.startedAt)}]`);
  }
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
  const entryName = (entry: Entry) => (entry.kind === "call" ? entry.name : entry.kind);
  const shown = activity.entries.slice(-ROW_LIMIT);
  const earlier = activity.entries.length - shown.length;
  const column = Math.max(8, ...shown.map((entry) => visibleWidth(entryName(entry)))) + GAP;
  const room = Math.max(0, width - visibleWidth(INDENT) - column - 1);

  const heading = theme.bold(theme.fg("accent", truncate(title, Math.max(0, width - 4))));
  const state = theme.fg(activity.state === "waiting" ? "warning" : "accent", activity.state);
  const values = renderValues(activity, now, theme);
  const pad = (text: string) => " ".repeat(column - visibleWidth(text));
  const lines = [
    renderHeader(heading, hints, width, theme),
    `${MARGIN}${renderIcon(activity, theme)} ${state}${pad(activity.state)}${values}`,
  ];
  if (earlier > 0) {
    const noun = earlier === 1 ? "entry" : "entries";
    lines.push(`${INDENT}${theme.fg("dim", `… ${earlier} earlier ${noun}`)}`);
  }
  for (const entry of shown) {
    const name = entryName(entry);
    const color = entry.kind === "call" ? "toolTitle" : "muted";
    const detail = describeEntry(entry, now, room, theme);
    lines.push(`${INDENT}${theme.fg(color, name)}${pad(name)}${detail}`);
  }
  return lines.map((line) => truncateToWidth(line, width, ""));
}

function openDialog(
  ui: ExtensionUIContext,
  build: (tui: TUI, theme: Theme) => Component,
): () => void {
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

export function showSelecting(ui: ExtensionUIContext, onKey: (key: string) => void): () => void {
  const draft = ui.getEditorText();
  return openDialog(ui, (tui, theme) => ({
    render(width) {
      const rule = theme.fg("borderMuted", "─".repeat(width));
      const wrapped = wrapTextWithAnsi(draft, Math.max(1, width - 4));
      const limit = Math.max(5, Math.floor(tui.terminal.rows * 0.3));
      const body = wrapped.slice(-limit).map((line, index) => {
        const lead = index === 0 ? theme.fg("accent", "❯") : " ";
        return `${lead} ${theme.fg("dim", line)}`;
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
    super(tui, { borderColor, selectList: getSelectListTheme() }, { paddingX: 2 });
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
    lines[1] = `${this.colors.fg("accent", "❯")} ${first.slice(2)}`;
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
