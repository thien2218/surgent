import { visibleWidth } from "@earendil-works/pi-tui";
import { isRecord } from "../utils.js";

const SUMMARY_WIDTH = 200;
const SUMMARY_KEYS = ["command", "query", "url", "pattern", "symbol", "path", "file", "paths"];
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function describe(key: string, value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" && item !== "");
  if (typeof value !== "string" || value === "") return [];
  return [key === "pattern" ? `"${value}"` : value];
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatLabel(agent: string, name?: string): string {
  return name ? `${agent}::${name}` : agent;
}

export function truncate(text: string, width: number): string {
  if (width < 1) return "";
  if (visibleWidth(text) <= width) return text;

  let kept = "";
  let used = 0;
  for (const { segment } of SEGMENTER.segment(text)) {
    const next = used + visibleWidth(segment);
    if (next > width - 1) break;
    kept += segment;
    used = next;
  }
  return `${kept}…`;
}

export function summarize(args: unknown): string {
  if (!isRecord(args)) return "";
  const parts = SUMMARY_KEYS.flatMap((key) => describe(key, args[key]));
  const fallback = Object.keys(args).length > 0 ? JSON.stringify(args) : "";
  const text = parts.length > 0 ? parts.join(" ") : fallback;
  return truncate(text.replace(/\s+/g, " ").trim(), SUMMARY_WIDTH);
}

export function formatTimer(duration: number): string {
  const seconds = Math.max(0, Math.floor(duration / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatElapsed(duration: number): string {
  const seconds = Math.max(0, Math.floor(duration / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}
