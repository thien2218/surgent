import { describe, expect, it } from "vitest";
import { formatElapsed, formatLabel, formatTimer, summarize, truncate } from "../../../src/subagents/format.js";

describe("tool argument summary", () => {
  it.each([
    [{ command: "pnpm test" }, "pnpm test"],
    [{ path: "src/auth/session.ts" }, "src/auth/session.ts"],
    [{ file: "src/auth/redirect.ts", edits: [{ start: "old", text: "new" }] }, "src/auth/redirect.ts"],
    [{ path: "src/", pattern: "returnTo" }, '"returnTo" src/'],
    [{ paths: ["src/auth", "src/ui"], glob: "*.ts" }, "src/auth src/ui"],
    [{ query: "oauth refresh token rotation", max: 3 }, "oauth refresh token rotation"],
    [{ url: "https://example.invalid/docs" }, "https://example.invalid/docs"],
    [{ path: "src/state.ts", symbol: "createState" }, "createState src/state.ts"],
  ])("shows the main arguments of %j", (args, summary) => {
    expect(summarize(args)).toBe(summary);
  });

  it("shows other arguments as JSON", () => {
    expect(summarize({ source: { file: "one.ts" }, target: 2 })).toBe('{"source":{"file":"one.ts"},"target":2}');
  });

  it.each([undefined, null, "text", 7, [], {}])("is empty for %j", (args) => {
    expect(summarize(args)).toBe("");
  });

  it("ignores main arguments that are not text", () => {
    expect(summarize({ path: 7, command: "" })).toBe('{"path":7,"command":""}');
    expect(summarize({ paths: [1, "src", ""] })).toBe("src");
  });

  it("keeps a summary on one line and limits its length", () => {
    expect(summarize({ command: "pnpm test \\\n\t  auth\n" })).toBe("pnpm test \\ auth");
    const summary = summarize({ command: "echo ".repeat(100) });
    expect(summary).toHaveLength(200);
    expect(summary.endsWith("…")).toBe(true);
  });
});

describe("label", () => {
  it("joins the agent and the name, and is the agent alone without a name", () => {
    expect(formatLabel("scout", "auth_module_survey")).toBe("scout::auth_module_survey");
    expect(formatLabel("planner")).toBe("planner");
  });
});

describe("text truncation", () => {
  it("keeps text that fits its width", () => {
    expect(truncate("scout::survey", 13)).toBe("scout::survey");
    expect(truncate("", 4)).toBe("");
  });

  it("cuts longer text to one character less than its width and ends it with an ellipsis", () => {
    expect(truncate("documenter::very_long_task_name_here", 32)).toBe("documenter::very_long_task_name…");
    expect(truncate("abcd", 3)).toBe("ab…");
    expect(truncate("abcd", 1)).toBe("…");
  });

  it("measures wide characters by the columns they take", () => {
    expect(truncate("日本語のテキスト", 16)).toBe("日本語のテキスト");
    expect(truncate("日本語のテキスト", 9)).toBe("日本語の…");
    expect(truncate("日本語のテキスト", 8)).toBe("日本語…");
  });

  it("returns nothing for a width below one", () => {
    expect(truncate("text", 0)).toBe("");
    expect(truncate("text", -2)).toBe("");
  });
});

describe("durations", () => {
  it.each([
    [0, "00:00"], [999, "00:00"], [23_000, "00:23"], [725_900, "12:05"], [6_000_000, "100:00"], [-50, "00:00"],
  ])("formats %d ms as timer %s", (duration, text) => {
    expect(formatTimer(duration)).toBe(text);
  });

  it.each([
    [0, "0s"], [9_400, "9s"], [59_999, "59s"], [60_000, "1m00s"], [125_000, "2m05s"], [-50, "0s"],
  ])("formats %d ms as elapsed time %s", (duration, text) => {
    expect(formatElapsed(duration)).toBe(text);
  });
});
