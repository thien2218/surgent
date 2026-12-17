import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { Subagent } from "../../../src/subagents/types.js";
import { renderList } from "../../../src/subagents/widget.js";

const NOW = 1_000_000;
const PLAIN = { fg: (_color: string, text: string) => text } as unknown as Theme;
const COLORS = ["borderMuted", "muted", "dim", "accent", "warning", "text", "error"];
const TAGGED = {
  fg: (color: string, text: string) => `\x1b[${31 + COLORS.indexOf(color)}m${text}\x1b[39m`,
} as unknown as Theme;

function tagged(subagents: Subagent[]): string[] {
  return renderList(subagents, NOW, 68, TAGGED).map((line) =>
    line.replace(/\x1b\[(\d+)m/g, (_code, value) => (value === "39" ? "</>" : `<${COLORS[Number(value) - 31]}>`)));
}

function subagent(overrides: Partial<Subagent> & { elapsed?: number; percent?: number; window?: number } = {}): Subagent {
  const { elapsed = 23, percent = 42, window = 256_000, ...rest } = overrides;
  return {
    name: "auth_module_survey", agent: "scout", state: "running", startedAt: NOW - elapsed * 1000, entries: [],
    cost: 0.312, context: { tokens: 0, contextWindow: window, percent }, ...rest,
  };
}

function row(overrides: Parameters<typeof subagent>[0], width = 68): string {
  return renderList([subagent(overrides)], NOW, width, PLAIN)[1]!;
}

describe("subagent list", () => {
  it("draws a header and one row per subagent in the given order", () => {
    const subagents = [
      subagent(),
      subagent({ name: "fix_login_redirect", agent: "general", state: "waiting", percent: 18, cost: 0.087, elapsed: 45 }),
      subagent({ name: "very_long_task_name_that_goes_on", agent: "documenter", percent: 7, window: 1_000_000, cost: 12.4, elapsed: 725 }),
    ];
    expect(renderList(subagents, NOW, 68, PLAIN)).toEqual([
      "── subagents ────────────────────────────────── ctrl+alt+s select ──",
      "   ● scout::auth_module_survey            42%/256K · $0.312 · 00:23 ",
      "   ○ general::fix_login_redirect          18%/256K · $0.087 · 00:45 ",
      "   ● documenter::very_long_task_name_…       7%/1M · $12.40 · 12:05 ",
    ]);
  });

  it.each([120, 68, 50, 46, 45, 30, 20, 8, 1])("fills exactly the width %i", (width) => {
    const lines = renderList([subagent(), subagent({ name: "second" })], NOW, width, PLAIN);
    expect(lines.map((line) => visibleWidth(line))).toEqual([width, width, width]);
    expect(renderList([], NOW, width, PLAIN).map((line) => visibleWidth(line))).toEqual([width]);
  });

  it("drops the key hints first when the header does not fit", () => {
    expect(renderList([subagent()], NOW, 35, PLAIN)[0]).toBe("── subagents ─ ctrl+alt+s select ──");
    expect(renderList([subagent()], NOW, 34, PLAIN)[0]).toBe("── subagents ─────────────────────");
    expect(renderList([subagent()], NOW, 13, PLAIN)[0]).toBe("── subagents ");
    expect(stripTerminalSequences(renderList([subagent()], NOW, 9, PLAIN)[0]!)).toBe("── subage");
  });

  it("gives the label the width that remains after a gap of 4 before the values", () => {
    expect(row({ name: "abcdefghij" }, 60)).toBe("   ● scout::abcdefghij            42%/256K · $0.312 · 00:23 ");
    expect(row({ name: "abcdefghij" }, 52)).toBe("   ● scout::abcdefghij    42%/256K · $0.312 · 00:23 ");
    expect(row({ name: "abcdefghij" }, 51)).toBe("   ● scout::abcdefgh…    42%/256K · $0.312 · 00:23 ");
    expect(row({ name: "abcdefghij" }, 37)).toBe("   ● s…    42%/256K · $0.312 · 00:23 ");
  });

  it.each([
    [undefined, "      0%"],
    [{ tokens: null, contextWindow: 200_000, percent: null }, " 0%/200K"],
    [{ tokens: 1, contextWindow: 10_000, percent: 0.4 }, "  0%/10K"],
    [{ tokens: 1, contextWindow: 128_000, percent: 99.5 }, "100%/12…"],
    [{ tokens: 1, contextWindow: 1_048_576, percent: 7 }, "   7%/1M"],
    [{ tokens: 1, contextWindow: 1_500_000, percent: 7 }, " 7%/1.5M"],
    [{ tokens: 1, contextWindow: 2_000_000, percent: 64.5 }, "  65%/2M"],
  ] as const)("shows the context %j as %j", (context, text) => {
    expect(row({ context: context ?? undefined, percent: undefined }).slice(-26, -18)).toBe(text);
  });

  it("shows no context usage as 0%", () => {
    const lines = renderList([{ ...subagent(), context: undefined }], NOW, 68, PLAIN);
    expect(lines[1]).toBe("   ● scout::auth_module_survey                  0% · $0.312 · 00:23 ");
  });

  it.each([
    [0, "$0.000"], [0.0004, "$0.000"], [0.3125, "$0.313"], [9.9994, "$9.999"], [9.9996, "$10.00"],
    [12.4, "$12.40"], [123.45, "$123.5"], [999.96, " $1000"], [1234.5, " $1235"], [12345.6, "$12346"],
    [123456.7, "$1234…"],
  ])("shows the cost %f as %j", (cost, text) => {
    expect(row({ cost }).slice(-15, -9)).toBe(text);
  });

  it.each([
    [0, "00:00"], [59.9, "00:59"], [60, "01:00"], [3599, "59:59"], [-5, "00:00"],
  ])("shows %f seconds since the run started as %s", (elapsed, text) => {
    expect(row({ elapsed }).slice(-6)).toBe(`${text} `);
  });

  it("keeps the values at the right edge when the timer passes 99 minutes", () => {
    expect(row({ elapsed: 6005 })).toBe("   ● scout::auth_module_survey           42%/256K · $0.312 · 100:05 ");
  });

  it("uses theme colors for each part", () => {
    const [header, running, waiting] = tagged([subagent(), subagent({ name: "second", state: "waiting" })]);
    expect(header).toBe([
      "<borderMuted>──</> <muted>subagents</> <borderMuted>", "─".repeat(34),
      "</> <dim>ctrl+alt+s select</> <borderMuted>──</>",
    ].join(""));
    expect(running).toBe([
      "   <accent>●</> <text>scout::auth_module_survey</>", " ".repeat(12),
      "<muted>42%/256K</><dim> · </><muted>$0.312</><dim> · </><muted>00:23</> ",
    ].join(""));
    expect(waiting).toContain("<warning>○</> <text>scout::second</>");
  });

  it.each([
    [70, "muted"], [70.1, "warning"], [90, "warning"], [90.1, "error"],
  ])("colors a context usage of %f percent as %s", (percent, color) => {
    expect(tagged([subagent({ percent })])[1]).toMatch(new RegExp(`<${color}>\\s*\\d+%/256K</>`));
  });

  it("draws only the header for an empty list", () => {
    expect(renderList([], NOW, 20, PLAIN)).toEqual(["── subagents ───────"]);
  });

  it("shows every row and no count line for up to 5 subagents", () => {
    const names = ["one", "two", "three", "four", "five"];
    const lines = renderList(names.map((name) => subagent({ name })), NOW, 68, PLAIN);
    expect(lines.slice(1).map((line) => line.trim().split(/\s+/)[1])).toEqual(names.map((name) => `scout::${name}`));
  });

  it.each([[6, "(5/6)"], [12, "(5/12)"]])("shows the first 5 of %i rows and the count line %s", (total, count) => {
    const names = Array.from({ length: total }, (_item, index) => `task_${index + 1}`);
    const lines = renderList(names.map((name) => subagent({ name })), NOW, 68, PLAIN);
    expect(lines).toHaveLength(7);
    expect(lines.slice(1, 6).map((line) => line.trim().split(/\s+/)[1])).toEqual([
      "scout::task_1", "scout::task_2", "scout::task_3", "scout::task_4", "scout::task_5",
    ]);
    expect(lines[6]).toBe(`   ${count}`);
  });

  it("draws the count line dimmed, starting in the icon column, and cut to the width", () => {
    const subagents = Array.from({ length: 12 }, (_item, index) => subagent({ name: `task_${index}` }));
    expect(tagged(subagents)[6]).toBe("   <dim>(5/12)</>");
    expect(stripTerminalSequences(renderList(subagents, NOW, 6, PLAIN)[6]!)).toBe("   (5/");
  });
});
