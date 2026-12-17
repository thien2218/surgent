import type { ContextUsage, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatLabel, formatTimer, truncate } from "./format.js";
import type { Subagent } from "./types.js";

const TITLE = "subagents";
const HINTS = "ctrl+alt+s select";
const ROW_LIMIT = 5;
const MARGIN = "   ";
const GAP = 4;
const CONTEXT_WIDTH = 8;
const COST_WIDTH = 6;
const SEPARATOR = " · ";
const MILLION = 1_000_000;

type Color = Parameters<Theme["fg"]>[0];

function clip(line: string, width: number): string {
  return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
}

function align(text: string, width: number): string {
  return truncate(text, width).padStart(width);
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

function renderHeader(width: number, theme: Theme): string {
  const rule = (length: number) => theme.fg("borderMuted", "─".repeat(Math.max(0, length)));
  const start = `${rule(2)} ${theme.fg("muted", TITLE)} `;
  const rest = width - visibleWidth(TITLE) - 4;
  const fill = rest - visibleWidth(HINTS) - 4;
  if (fill < 1) return clip(`${start}${rule(rest)}`, width);
  return `${start}${rule(fill)} ${theme.fg("dim", HINTS)} ${rule(2)}`;
}

function renderRow(subagent: Subagent, now: number, width: number, theme: Theme): string {
  const separator = theme.fg("dim", SEPARATOR);
  const timer = formatTimer(now - subagent.startedAt);
  const values = [
    theme.fg(colorContext(subagent.context), align(formatContext(subagent.context), CONTEXT_WIDTH)),
    theme.fg("muted", align(formatCost(subagent.cost), COST_WIDTH)),
    theme.fg("muted", timer),
  ].join(separator);
  const taken = CONTEXT_WIDTH + COST_WIDTH + visibleWidth(timer) + 2 * visibleWidth(SEPARATOR);
  const room = Math.max(0, width - visibleWidth(MARGIN) - 2 - GAP - taken - 1);
  const label = truncate(formatLabel(subagent.agent, subagent.name), room);
  const gap = " ".repeat(room - visibleWidth(label) + GAP);
  const icon = subagent.state === "waiting" ? theme.fg("warning", "○") : theme.fg("accent", "●");
  return clip(`${MARGIN}${icon} ${theme.fg("text", label)}${gap}${values} `, width);
}

export function renderList(
  subagents: readonly Subagent[],
  now: number,
  width: number,
  theme: Theme,
): string[] {
  const shown = subagents.slice(0, ROW_LIMIT);
  const lines = [
    renderHeader(width, theme),
    ...shown.map((subagent) => renderRow(subagent, now, width, theme)),
  ];
  if (subagents.length > ROW_LIMIT) {
    const count = theme.fg("dim", `(${shown.length}/${subagents.length})`);
    lines.push(clip(`${MARGIN}${count}`, width));
  }
  return lines;
}
