import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { Activity, Entry, Panel, PanelAction, Subagent } from "../../../src/subagents/types.js";
import { claim, reduce, renderList, renderTarget, showSelecting, showTarget } from "../../../src/subagents/widget.js";
import { capturePrompts } from "../../helpers/prompt.js";

const NOW = 1_000_000;
const PLAIN = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const COLORS = ["borderMuted", "muted", "dim", "accent", "warning", "text", "error", "success", "toolTitle", "toolOutput"];
const CODES = [31, 32, 33, 34, 35, 36, 37, 91, 92, 93];
const TAGGED = {
  fg: (color: string, text: string) => `\x1b[${CODES[COLORS.indexOf(color)]}m${text}\x1b[39m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;
const KEYS = { toggle: "\x1b\x13", up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b", stop: "\x04" };

function tag(line: string): string {
  return line.replace(/\x1b\[(\d+)m/g, (_code, value) => {
    if (value === "39") return "</>";
    if (value === "1") return "<b>";
    return value === "22" ? "</b>" : `<${COLORS[CODES.indexOf(Number(value))]}>`;
  });
}

function tagged(subagents: Subagent[], highlight?: string): string[] {
  return renderList(subagents, highlight, NOW, 68, TAGGED).map(tag);
}

function subagent(overrides: Partial<Subagent> & { elapsed?: number; percent?: number; window?: number } = {}): Subagent {
  const { elapsed = 23, percent = 42, window = 256_000, ...rest } = overrides;
  return {
    name: "auth_module_survey", agent: "scout", state: "running", startedAt: NOW - elapsed * 1000, entries: [],
    cost: 0.312, context: { tokens: 0, contextWindow: window, percent }, ...rest,
  };
}

function row(overrides: Parameters<typeof subagent>[0], width = 68): string {
  return renderList([subagent(overrides)], undefined, NOW, width, PLAIN)[1]!;
}

describe("subagent list", () => {
  it("draws a header and one row per subagent in the given order", () => {
    const subagents = [
      subagent(),
      subagent({ name: "fix_login_redirect", agent: "general", state: "waiting", percent: 18, cost: 0.087, elapsed: 45 }),
      subagent({ name: "very_long_task_name_that_goes_on", agent: "documenter", percent: 7, window: 1_000_000, cost: 12.4, elapsed: 725 }),
    ];
    expect(renderList(subagents, undefined, NOW, 68, PLAIN)).toEqual([
      "── subagents ────────────────────────────────── ctrl+alt+s select ──",
      "   ● scout::auth_module_survey            42%/256K · $0.312 · 00:23 ",
      "   ○ general::fix_login_redirect          18%/256K · $0.087 · 00:45 ",
      "   ● documenter::very_long_task_name_…       7%/1M · $12.40 · 12:05 ",
    ]);
  });

  it.each([120, 68, 50, 46, 45, 30, 20, 8, 1])("fills exactly the width %i", (width) => {
    const lines = renderList([subagent(), subagent({ name: "second" })], undefined, NOW, width, PLAIN);
    expect(lines.map((line) => visibleWidth(line))).toEqual([width, width, width]);
    expect(renderList([], undefined, NOW, width, PLAIN).map((line) => visibleWidth(line))).toEqual([width]);
  });

  it("drops the key hints first when the header does not fit", () => {
    expect(renderList([subagent()], undefined, NOW, 35, PLAIN)[0]).toBe("── subagents ─ ctrl+alt+s select ──");
    expect(renderList([subagent()], undefined, NOW, 34, PLAIN)[0]).toBe("── subagents ─────────────────────");
    expect(renderList([subagent()], undefined, NOW, 13, PLAIN)[0]).toBe("── subagents ");
    expect(renderList([subagent()], undefined, NOW, 9, PLAIN)[0]).toBe("── suba… ");
    expect(stripTerminalSequences(renderList([subagent()], undefined, NOW, 3, PLAIN)[0]!)).toBe("── ");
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
    const lines = renderList([{ ...subagent(), context: undefined }], undefined, NOW, 68, PLAIN);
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
    expect(renderList([], undefined, NOW, 20, PLAIN)).toEqual(["── subagents ───────"]);
  });

  it("shows every row and no count line for up to 5 subagents", () => {
    const names = ["one", "two", "three", "four", "five"];
    const lines = renderList(names.map((name) => subagent({ name })), undefined, NOW, 68, PLAIN);
    expect(lines.slice(1).map((line) => line.trim().split(/\s+/)[1])).toEqual(names.map((name) => `scout::${name}`));
  });

  it.each([[6, "(5/6)"], [12, "(5/12)"]])("shows the first 5 of %i rows and the count line %s", (total, count) => {
    const names = Array.from({ length: total }, (_item, index) => `task_${index + 1}`);
    const lines = renderList(names.map((name) => subagent({ name })), undefined, NOW, 68, PLAIN);
    expect(lines).toHaveLength(7);
    expect(lines.slice(1, 6).map((line) => line.trim().split(/\s+/)[1])).toEqual([
      "scout::task_1", "scout::task_2", "scout::task_3", "scout::task_4", "scout::task_5",
    ]);
    expect(lines[6]).toBe(`   ${count}`);
  });

  it("draws the count line dimmed, starting in the icon column, and cut to the width", () => {
    const subagents = Array.from({ length: 12 }, (_item, index) => subagent({ name: `task_${index}` }));
    expect(tagged(subagents)[6]).toBe("   <dim>(5/12)</>");
    expect(stripTerminalSequences(renderList(subagents, undefined, NOW, 6, PLAIN)[6]!)).toBe("   (5/");
  });
});

function named(...names: string[]): Subagent[] {
  return names.map((name) => subagent({ name }));
}

function labels(lines: string[]): string[] {
  return lines.slice(1).map((line) => line.trim().split(/\s+/).find((part) => part.includes("::")) ?? line.trim());
}

describe("subagent list while selecting", () => {
  it("marks the highlighted row and shows the keys of the selecting state", () => {
    const subagents = [
      subagent(),
      subagent({ name: "fix_login_redirect", agent: "general", state: "waiting", percent: 18, cost: 0.087, elapsed: 45 }),
    ];
    expect(renderList(subagents, "fix_login_redirect", NOW, 68, PLAIN)).toEqual([
      "── subagents ────── ↑↓ move · enter open · ctrl+d stop · esc back ──",
      "   ● scout::auth_module_survey            42%/256K · $0.312 · 00:23 ",
      " ▸ ○ general::fix_login_redirect          18%/256K · $0.087 · 00:45 ",
    ]);
  });

  it("draws the marker and the highlighted label in the accent color", () => {
    const [header, first, second] = tagged(named("one", "two"), "two");
    expect(header).toContain("<dim>↑↓ move · enter open · ctrl+d stop · esc back</>");
    expect(first).toContain("   <accent>●</> <text>scout::one</>");
    expect(second).toContain(" <accent>▸</> <accent>●</> <accent>scout::two</>");
  });

  it.each([
    [1, 1], [2, 1], [3, 1], [4, 2], [7, 5], [10, 8], [11, 8], [12, 8],
  ])("shows 5 of 12 rows around the highlight on row %i, starting at row %i", (row, first) => {
    const subagents = named(...Array.from({ length: 12 }, (_item, index) => `task_${index + 1}`));
    const lines = renderList(subagents, `task_${row}`, NOW, 68, PLAIN);
    expect(labels(lines.slice(0, 6))).toEqual(Array.from({ length: 5 }, (_item, index) => `scout::task_${first + index}`));
    expect(lines.filter((line) => line.startsWith(" ▸ "))).toEqual([lines[row - first + 1]]);
    expect(lines[6]).toBe(`   (${row}/12)`);
  });

  it("shows every row and no position line for up to 5 subagents", () => {
    const lines = renderList(named("one", "two", "three", "four", "five"), "five", NOW, 68, PLAIN);
    expect(lines).toHaveLength(6);
    expect(lines[5]).toMatch(/^ ▸ ● scout::five/);
  });

  it("falls back to the first rows and the row count when the highlight is not in the list", () => {
    const subagents = named(...Array.from({ length: 7 }, (_item, index) => `task_${index + 1}`));
    const lines = renderList(subagents, "gone", NOW, 68, PLAIN);
    expect(labels(lines.slice(0, 6))[0]).toBe("scout::task_1");
    expect(lines.some((line) => line.includes("▸"))).toBe(false);
    expect(lines[6]).toBe("   (5/7)");
  });

  it.each([68, 50, 30, 8, 1])("stays within the width %i", (width) => {
    const lines = renderList(named("one", "two"), "two", NOW, width, PLAIN);
    expect(lines.map((line) => visibleWidth(line))).toEqual([width, width, width]);
  });
});

function reduced(panel: Panel, action: PanelAction, ...names: string[]): Panel {
  return reduce(panel, action, named(...names));
}

describe("widget state", () => {
  const selecting = (name: string): Panel => ({ mode: "selecting", name });
  const target = (name: string): Panel => ({ mode: "target", name });
  const normal: Panel = { mode: "normal" };

  it("starts selecting on the first row and does nothing while no subagent is active", () => {
    expect(reduced(normal, { type: "toggle" }, "one", "two")).toEqual(selecting("one"));
    expect(reduced(normal, { type: "toggle" })).toEqual(normal);
  });

  it.each([selecting("two"), target("two")])("returns from %j to normal on toggle", (panel) => {
    expect(reduced(panel, { type: "toggle" }, "one", "two")).toEqual(normal);
  });

  it.each([
    ["one", "down", "two"], ["two", "down", "three"], ["three", "down", "one"],
    ["one", "up", "three"], ["three", "up", "two"], ["gone", "down", "one"], ["gone", "up", "one"],
  ] as const)("moves the highlight from %s %s to %s", (from, type, to) => {
    expect(reduced(selecting(from), { type }, "one", "two", "three")).toEqual(selecting(to));
  });

  it("opens the highlighted subagent as the target, unless it is no longer active", () => {
    expect(reduced(selecting("two"), { type: "open" }, "one", "two")).toEqual(target("two"));
    expect(reduced(selecting("gone"), { type: "open" }, "one", "two")).toEqual(selecting("gone"));
  });

  it("goes one state back, highlighting the subagent that was the target", () => {
    expect(reduced(target("two"), { type: "back" }, "one", "two")).toEqual(selecting("two"));
    expect(reduced(selecting("two"), { type: "back" }, "one", "two")).toEqual(normal);
  });

  it.each([{ type: "up" }, { type: "down" }, { type: "open" }] as const)("ignores %j with a target open", (action) => {
    expect(reduced(target("two"), action, "one", "two")).toEqual(target("two"));
  });

  it.each([
    { type: "up" }, { type: "down" }, { type: "open" }, { type: "back" }, { type: "idle", name: "one" },
  ] as const)("ignores %j in the normal state", (action) => {
    expect(reduced(normal, action, "one", "two")).toEqual(normal);
  });

  it.each([
    ["two", "two", selecting("three")],
    ["three", "three", selecting("one")],
    ["one", "two", selecting("one")],
    ["gone", "two", selecting("gone")],
  ])("with the highlight on %s, moves it for an idle %s to %j", (from, name, panel) => {
    expect(reduced(selecting(from), { type: "idle", name }, "one", "two", "three")).toEqual(panel);
  });

  it("highlights the first row when the list no longer has the idle subagent", () => {
    expect(reduced(selecting("two"), { type: "idle", name: "two" }, "one", "three")).toEqual(selecting("one"));
  });

  it("returns to normal when the last active subagent becomes idle", () => {
    expect(reduced(selecting("one"), { type: "idle", name: "one" }, "one")).toEqual(normal);
    expect(reduced(target("one"), { type: "idle", name: "one" }, "one")).toEqual(normal);
    expect(reduced(selecting("one"), { type: "idle", name: "one" })).toEqual(normal);
  });

  it("closes a target that becomes idle and keeps one whose subagent is still active", () => {
    expect(reduced(target("two"), { type: "idle", name: "two" }, "one", "two")).toEqual(normal);
    expect(reduced(target("two"), { type: "idle", name: "one" }, "one", "two")).toEqual(target("two"));
  });
});

describe("widget keys", () => {
  const panels = { selecting: { mode: "selecting", name: "one" }, target: { mode: "target", name: "one" } } as const;

  it.each(Object.values(KEYS).concat("a", "\t"))("claims nothing in the normal state for %j", (key) => {
    expect(claim({ mode: "normal" }, key)).toBeUndefined();
  });

  it.each([
    [KEYS.toggle, { type: "toggle" }], [KEYS.up, { type: "up" }], [KEYS.down, { type: "down" }],
    [KEYS.enter, { type: "open" }], [KEYS.escape, { type: "back" }], [KEYS.stop, "stop"],
    ["a", undefined], ["\t", undefined], ["\x1b[C", undefined],
  ])("maps %j while selecting to %j", (key, claimed) => {
    expect(claim(panels.selecting, key)).toEqual(claimed);
  });

  it.each([
    [KEYS.toggle, { type: "toggle" }], [KEYS.escape, { type: "back" }], [KEYS.stop, "stop"],
    [KEYS.up, undefined], [KEYS.down, undefined], [KEYS.enter, undefined], ["a", undefined],
  ])("maps %j with a target open to %j", (key, claimed) => {
    expect(claim(panels.target, key)).toEqual(claimed);
  });
});

function call(name: string, summary: string, status: "running" | "done" | "error" = "done", elapsed = 0): Entry {
  return { kind: "call", id: `${name}-${summary}`, name, summary, status, startedAt: NOW - elapsed * 1000 };
}

function activity(entries: Entry[], overrides: Partial<Activity> = {}): Activity {
  return {
    state: "running", startedAt: NOW - 72_000, entries, cost: 0.087,
    context: { tokens: 0, contextWindow: 256_000, percent: 18 }, ...overrides,
  };
}

function target(entries: Entry[], overrides: Partial<Activity> = {}, width = 68, theme = PLAIN): string[] {
  return renderTarget("general::fix_login_redirect", "ctrl+d stop · esc back", activity(entries, overrides), NOW, width, theme);
}

const RECENT: Entry[] = [
  call("grep", '"returnTo" src/'),
  call("patch", "src/auth/redirect.ts"),
  call("bash", "pnpm test", "error"),
  { kind: "steer", text: "Run only the auth tests, not the full suite" },
  call("bash", "pnpm test auth", "running", 9),
];

describe("target view", () => {
  it("draws the header, the state row, the count of earlier entries, and the last 5 entries", () => {
    const earlier = Array.from({ length: 12 }, (_item, index) => call("read", `src/file_${index}.ts`));
    expect(target([...earlier, ...RECENT])).toEqual([
      "── general::fix_login_redirect ─────────── ctrl+d stop · esc back ──",
      "   ● running     18%/256K · $0.087 · 01:12",
      "     … 12 earlier entries",
      '     grep        "returnTo" src/ [✓]',
      "     patch       src/auth/redirect.ts [✓]",
      "     bash        pnpm test [✗]",
      "     steer       Run only the auth tests, not the full suite",
      "     bash        pnpm test auth [9s]",
    ]);
  });

  it("shows the task and no count line for up to 5 entries", () => {
    expect(target([{ kind: "task", text: "Fix the\n  login redirect" }, call("read", "src/auth.ts")], { state: "waiting" })).toEqual([
      "── general::fix_login_redirect ─────────── ctrl+d stop · esc back ──",
      "   ○ waiting     18%/256K · $0.087 · 01:12",
      "     task        Fix the login redirect",
      "     read        src/auth.ts [✓]",
    ]);
  });

  it("counts a single earlier entry and shows only the state row without entries", () => {
    expect(target([{ kind: "task", text: "Task" }, ...RECENT])[2]).toBe("     … 1 earlier entry");
    expect(target([], { context: undefined })).toEqual([
      "── general::fix_login_redirect ─────────── ctrl+d stop · esc back ──",
      "   ● running           0% · $0.087 · 01:12",
    ]);
  });

  it("widens the first column to the longest tool name shown", () => {
    const entries = [call("web_search", "oauth refresh token rotation"), { kind: "steer", text: "Also cover token rotation" } as const];
    expect(target(entries).slice(1)).toEqual([
      "   ● running       18%/256K · $0.087 · 01:12",
      "     web_search    oauth refresh token rotation [✓]",
      "     steer         Also cover token rotation",
    ]);
    const hidden = [call("a_very_long_tool_name", "first"), ...RECENT];
    expect(target(hidden)[3]).toBe('     grep        "returnTo" src/ [✓]');
  });

  it("cuts the second column at the right margin and keeps the status of a tool call", () => {
    const text = "Run only the auth tests and leave the rest of the suite alone";
    const lines = target([{ kind: "steer", text }, call("bash", `pnpm test ${"auth ".repeat(12)}`, "running", 75)], {}, 40);
    expect(lines[2]).toBe("     steer       Run only the auth tes…");
    expect(lines[3]).toBe("     bash        pnpm test aut… [1m15s]");
    expect(lines.slice(2).map((line) => visibleWidth(line))).toEqual([39, 39]);
  });

  it("shows only the status of a tool call without arguments", () => {
    expect(target([call("code_map", "")])[2]).toBe("     code_map    [✓]");
  });

  it("drops the hints, then cuts the title, when the header does not fit", () => {
    expect(target([], {}, 58)[0]).toBe("── general::fix_login_redirect ─ ctrl+d stop · esc back ──");
    expect(target([], {}, 57)[0]).toBe(`── general::fix_login_redirect ${"─".repeat(26)}`);
    expect(target([], {}, 31)[0]).toBe("── general::fix_login_redirect ");
    expect(target([], {}, 30)[0]).toBe("── general::fix_login_redire… ");
  });

  it.each([68, 40, 20, 8, 1])("stays within the width %i", (width) => {
    for (const line of target([{ kind: "task", text: "Task" }, ...RECENT, ...RECENT], {}, width)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  it("uses theme colors for each part", () => {
    const entries = [{ kind: "task", text: "Task" } as const, ...RECENT];
    const lines = target(entries, { state: "waiting", context: { tokens: 0, contextWindow: 256_000, percent: 95 } }, 68, TAGGED).map(tag);
    expect(lines).toEqual([
      "<borderMuted>──</> <b><accent>general::fix_login_redirect</></b> <borderMuted>───────────</> <dim>ctrl+d stop · esc back</> <borderMuted>──</>",
      "   <warning>○</> <warning>waiting</>     <error>95%/256K</><dim> · </><muted>$0.087</><dim> · </><muted>01:12</>",
      "     <dim>… 1 earlier entry</>",
      '     <toolTitle>grep</>        <toolOutput>"returnTo" src/</> <success>[✓]</>',
      "     <toolTitle>patch</>       <toolOutput>src/auth/redirect.ts</> <success>[✓]</>",
      "     <toolTitle>bash</>        <toolOutput>pnpm test</> <error>[✗]</>",
      "     <muted>steer</>       <text>Run only the auth tests, not the full suite</>",
      "     <toolTitle>bash</>        <toolOutput>pnpm test auth</> <accent>[9s]</>",
    ]);
    expect(target([], {}, 68, TAGGED).map(tag)[1]).toContain("<accent>●</> <accent>running</>");
  });
});

function dialogs() {
  const custom = vi.fn<ExtensionUIContext["custom"]>();
  const getEditorText = vi.fn<ExtensionUIContext["getEditorText"]>(() => "draft");
  const shown = capturePrompts(custom);
  const lines = (index = 0) => shown[index]!.text().split("\n").map((line) => line.trimEnd());
  const opened = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  return { ui: { custom, getEditorText } as unknown as ExtensionUIContext, custom, getEditorText, shown, lines, opened };
}

describe("selecting dialog", () => {
  it("reads the editor's draft once before it opens and draws it between two rules without a cursor", async () => {
    const { ui, custom, getEditorText, shown, lines, opened } = dialogs();
    getEditorText.mockReturnValue("then update the changelog");
    showSelecting(ui, () => {});
    await opened();
    expect(getEditorText).toHaveBeenCalledOnce();
    expect(getEditorText.mock.invocationCallOrder[0]).toBeLessThan(custom.mock.invocationCallOrder[0]!);
    expect(lines()).toEqual(["─".repeat(100), "❯ then update the changelog", "─".repeat(100)]);
    expect(shown[0]!.component.render(100).join("")).not.toContain("\x1b");
  });

  it("draws an empty draft as an empty line and a long one on several lines", async () => {
    const { ui, getEditorText, lines, opened } = dialogs();
    getEditorText.mockReturnValueOnce("").mockReturnValueOnce(`first line\n${"word ".repeat(30).trim()}`);
    showSelecting(ui, () => {});
    showSelecting(ui, () => {});
    await opened();
    expect(lines(0)).toEqual(["─".repeat(100), "❯", "─".repeat(100)]);
    expect(lines(1)).toEqual([
      "─".repeat(100), "❯ first line", `  ${"word ".repeat(19).trim()}`, `  ${"word ".repeat(11).trim()}`, "─".repeat(100),
    ]);
  });

  it("shows the last lines of a draft that is longer than the editor's height", async () => {
    const { ui, getEditorText, lines, opened } = dialogs();
    getEditorText.mockReturnValue(Array.from({ length: 20 }, (_item, index) => `line ${index + 1}`).join("\n"));
    showSelecting(ui, () => {});
    await opened();
    expect(lines().slice(1, -1)).toEqual(["❯ line 9", ...Array.from({ length: 11 }, (_item, index) => `  line ${index + 10}`)]);
  });

  it("dims the draft and draws the rules in the muted border color", async () => {
    const custom = vi.fn<ExtensionUIContext["custom"]>(async (factory) => {
      const component = await factory({ terminal: { rows: 40 } } as never, TAGGED, {} as never, () => {});
      expect(component.render(12).map(tag)).toEqual([
        `<borderMuted>${"─".repeat(12)}</>`, "<accent>❯</> <dim>draft</>", `<borderMuted>${"─".repeat(12)}</>`,
      ]);
      return undefined as never;
    });
    showSelecting({ custom, getEditorText: () => "draft" } as unknown as ExtensionUIContext, () => {});
    expect(custom).toHaveBeenCalledOnce();
  });

  it("passes every key on and edits nothing", async () => {
    const { ui, shown, lines, opened } = dialogs();
    const keys: string[] = [];
    showSelecting(ui, (key) => { keys.push(key); });
    await opened();
    for (const key of ["a", KEYS.up, KEYS.enter, KEYS.stop, "\x7f"]) shown[0]!.component.handleInput?.(key);
    expect(keys).toEqual(["a", KEYS.up, KEYS.enter, KEYS.stop, "\x7f"]);
    expect(lines()[1]).toBe("❯ draft");
  });

  it("closes when the returned function is called", async () => {
    const { ui, shown, opened } = dialogs();
    const close = showSelecting(ui, () => {});
    await opened();
    expect(shown[0]!.closed).toBe(false);
    close();
    close();
    await vi.waitFor(() => expect(shown[0]!.closed).toBe(true));
  });

  it.each([100, 12])("stays within the width %i", async (width) => {
    const { ui, getEditorText, shown, opened } = dialogs();
    getEditorText.mockReturnValue("then update the changelog");
    showSelecting(ui, () => {});
    await opened();
    for (const line of shown[0]!.component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  });
});

describe("target dialog", () => {
  async function open(claimed: string[] = []) {
    const fixture = dialogs();
    const keys: string[] = [];
    const sent: string[] = [];
    const close = showTarget(fixture.ui, (key) => {
      keys.push(key);
      return claimed.includes(key);
    }, (text) => { sent.push(text); });
    await fixture.opened();
    const type = (...input: string[]) => { for (const key of input) fixture.shown[0]!.component.handleInput?.(key); };
    return { ...fixture, keys, sent, close, type };
  }

  it("is an empty editor drawn like the main editor", async () => {
    const { lines } = await open();
    expect(lines()).toEqual(["─".repeat(100), "❯", "─".repeat(100)]);
  });

  it("offers each key first and edits with the keys that are not claimed", async () => {
    const { lines, keys, type } = await open([KEYS.stop, KEYS.escape]);
    type("a", "b", KEYS.stop, "c", KEYS.escape, "\x7f");
    expect(keys).toEqual(["a", "b", KEYS.stop, "c", KEYS.escape, "\x7f"]);
    expect(lines()[1]).toBe("❯ ab");
  });

  it("sends the text at Enter and clears itself", async () => {
    const { lines, sent, type } = await open();
    type(..."also cover the logout path", KEYS.enter);
    expect(sent).toEqual(["also cover the logout path"]);
    expect(lines()[1]).toBe("❯");
    type(..."/skill and !bash too", KEYS.enter);
    expect(sent).toEqual(["also cover the logout path", "/skill and !bash too"]);
  });

  it("sends nothing at Enter without text", async () => {
    const { sent, type } = await open();
    type(KEYS.enter, " ", " ", KEYS.enter);
    expect(sent).toEqual([]);
  });

  it("does not send when Enter is claimed", async () => {
    const { sent, lines, type } = await open([KEYS.enter]);
    type("a", KEYS.enter);
    expect(sent).toEqual([]);
    expect(lines()[1]).toBe("❯ a");
  });

  it("closes when the returned function is called", async () => {
    const { shown, close } = await open();
    close();
    await vi.waitFor(() => expect(shown[0]!.closed).toBe(true));
  });

  it.each([100, 12, 3])("stays within the width %i", async (width) => {
    const { shown, type } = await open();
    type(..."text");
    for (const line of shown[0]!.component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  });
});
