import { initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { showPlanUi, showRun } from "../../../src/commands/render.js";
import { commandContext } from "../../helpers/commands.js";
import { fakeSubsession } from "../../helpers/pool.js";
import { capturePrompts } from "../../helpers/prompt.js";

function text(component: Component, width = 100) {
  return component.render(width).map(stripTerminalSequences).join("\n");
}

beforeAll(() => {
  initTheme("dark", false);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("plan review UI contract", () => {
  it.each([null, "/workspace/plan.md"])(
    "offers actions appropriate to saved path %j",
    async (path) => {
      const { ctx, interact } = commandContext("/unused");
      interact((component) => {
        const rendered = text(component);
        expect(rendered).toContain("Review this plan");
        expect(rendered).toContain("Implement this plan");
        expect(rendered).toContain("Save and exit");
        expect(rendered.includes("Open plan in external editor")).toBe(path !== null);
        component.handleInput?.("\x1b");
      });

      expect(await showPlanUi(ctx, "Review this plan", path)).toEqual({ kind: "discard" });
    },
  );

  it("shows a fallback when planner output is whitespace", async () => {
    const { ctx, interact } = commandContext("/unused");
    interact((component) => {
      expect(text(component)).toContain("No planner output yet.");
      component.handleInput?.("\x1b");
    });

    await showPlanUi(ctx, " \n ", null);
  });

  it.each([
    { down: 0, action: "forward" },
    { down: 1, action: "open" },
    { down: 2, action: "save" },
  ])("maps selected $action option to its loop action", async ({ down, action }) => {
    const { ctx, interact } = commandContext("/unused");
    interact((component) => {
      component.handleInput?.("\t");
      for (let index = 0; index < down; index++) component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });

    expect(await showPlanUi(ctx, "Plan", "/workspace/plan.md")).toEqual({ kind: action });
  });

  it("returns typed feedback rather than forwarding the plan", async () => {
    const { ctx, interact } = commandContext("/unused");
    interact((component) => {
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("  Add rollback steps");
      component.handleInput?.("\n");
      component.handleInput?.("Keep changes reversible  ");
      component.handleInput?.("\r");
    });

    expect(await showPlanUi(ctx, "Plan", null)).toEqual({
      kind: "feedback",
      feedback: "Add rollback steps\nKeep changes reversible",
    });
  });

  it("bounds resized plan review and keeps feedback cursor visible when rows permit", async () => {
    const { ctx, interact, tui } = commandContext("/unused");
    interact((component) => {
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("Feedback line\n".repeat(12));

      for (const height of [40, 14, 11, 8, 5, 0, 12, 40]) {
        Object.defineProperty(tui.terminal, "rows", { value: height, configurable: true });
        for (const width of [1, 8, 20, 48]) {
          const lines = component.render(width);
          expect(lines.length).toBeLessThanOrEqual(Math.max(0, height - 3));
          expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
          if (height > 11 && width >= 20) {
            expect(lines.some((line) => line.includes(CURSOR_MARKER))).toBe(true);
          }
        }
      }
      component.handleInput?.("\x1b");
    });

    expect(await showPlanUi(ctx, "Long plan paragraph\n\n".repeat(100), null)).toEqual({ kind: "discard" });
  });

  it.each([false, true])("discards on Escape with action focus %j", async (editing) => {
    const { ctx, interact } = commandContext("/unused");
    interact((component) => {
      if (editing) component.handleInput?.("\t");
      component.handleInput?.("\x1b");
    });

    expect(await showPlanUi(ctx, "Plan", null)).toEqual({ kind: "discard" });
  });
});

describe("command run view", () => {
  const KEYS = { toggle: "\x1b\x13", enter: "\r", escape: "\x1b", stop: "\x04" };
  const RULE = "─".repeat(100);

  function setup(agent = "planner") {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(38_000);
    const context = commandContext("/unused");
    const shown = capturePrompts(context.ui.custom);
    const subsession = fakeSubsession("child");
    const pending = showRun(context.ctx, agent, subsession, "Plan the cache");
    const widget = () => {
      const factory = context.ui.setWidget.mock.calls[0]?.[1];
      if (typeof factory !== "function") throw new Error("Missing run widget factory");
      const component = factory(context.tui, context.ui.theme);
      onTestFinished(() => component.dispose?.());
      return component;
    };
    const lines = (width = 68) => widget().render(width).map((line) => stripTerminalSequences(line).trimEnd());
    const press = async (...keys: string[]) => {
      await vi.waitFor(() => expect(shown).toHaveLength(1));
      for (const key of keys) shown[0]!.component.handleInput?.(key);
    };
    const dialog = () => shown[0]!.text().split("\n").map((line) => line.trimEnd());
    return { ...context, shown, subsession, pending, widget, lines, press, dialog };
  }

  it("shows the run in the target view under the agent name with the stop hint", async () => {
    const { ui, subsession, lines, dialog, press } = setup();
    subsession.change({
      cost: 0.041,
      context: { tokens: 30_720, contextWindow: 256_000, percent: 12 },
      entries: [
        { kind: "task", text: "Plan the cache" },
        { kind: "call", id: "1", name: "code_map", summary: "src/auth", startedAt: 2_000, status: "done" },
        { kind: "steer", text: "Also cover token rotation" },
        { kind: "call", id: "2", name: "read", summary: "src/auth/redirect.ts", startedAt: 36_000, status: "running" },
      ],
    });

    expect(ui.setWidget).toHaveBeenCalledExactlyOnceWith("planner", expect.any(Function));
    expect(lines()).toEqual([
      "── planner ────────────────────────────────────────── ctrl+d stop ──",
      "   ● running     12%/256K · $0.041 · 00:37",
      "     task        Plan the cache",
      "     code_map    src/auth [✓]",
      "     steer       Also cover token rotation",
      "     read        src/auth/redirect.ts [2s]",
    ]);
    await press();
    expect(dialog()).toEqual([RULE, "❯", RULE]);
  });

  it("starts the run with the input and returns its result", async () => {
    const { subsession, pending } = setup("documenter");
    expect(subsession.run).toHaveBeenCalledExactlyOnceWith("Plan the cache");
    subsession.runs[0]!.finish({ output: "Plan text" });
    expect(await pending).toEqual({ outcome: "done", output: "Plan text", usage: { input: 0, output: 0, cost: 0 } });
  });

  it("renders again on every change of the run and once per second until the widget is disposed", () => {
    const { subsession, widget, tui } = setup();
    const component = widget();
    subsession.change({ cost: 1 });
    expect(tui.requestRender).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(tui.requestRender).toHaveBeenCalledTimes(3);

    component.dispose?.();
    subsession.change({ cost: 2 });
    vi.advanceTimersByTime(2_000);
    expect(tui.requestRender).toHaveBeenCalledTimes(3);
    expect(subsession.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the run on ctrl+d and keeps the key from the dialog's editor", async () => {
    const { subsession, pending, press, dialog } = setup();
    await press("a", KEYS.stop);
    expect(subsession.abort).toHaveBeenCalledOnce();
    expect(dialog()[1]).toBe("❯ a");
    expect(await pending).toMatchObject({ outcome: "aborted" });
  });

  it("does nothing on Esc and ctrl+alt+s", async () => {
    const { subsession, shown, press, dialog } = setup();
    await press("a", KEYS.escape, KEYS.toggle);
    expect(subsession.abort).not.toHaveBeenCalled();
    expect(shown[0]!.closed).toBe(false);
    expect(dialog()[1]).toBe("❯ a");
  });

  it("sends typed text to the run as a steering message and clears the dialog's editor", async () => {
    const { subsession, press, dialog, ui } = setup();
    await press(KEYS.enter, ..."/skill:review now", KEYS.enter);
    expect(subsession.steer).toHaveBeenCalledExactlyOnceWith("/skill:review now");
    expect(dialog()).toEqual([RULE, "❯", RULE]);
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("shows a notice with the reason when the run refuses the text", async () => {
    const { subsession, press, ui } = setup();
    subsession.steer.mockRejectedValueOnce(new Error("Subsession is not running"));
    await press(..."late", KEYS.enter);
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledExactlyOnceWith("planner: Subsession is not running", "warning"));
  });

  it("closes the dialog and removes the widget when the run ends", async () => {
    const { subsession, pending, shown, press, ui } = setup();
    await press();
    subsession.runs[0]!.finish();
    await pending;
    expect(shown[0]!.closed).toBe(true);
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
  });

  it("removes the widget and starts no run when the view cannot be shown", async () => {
    const { ctx, ui } = commandContext("/unused");
    ui.setWidget.mockImplementationOnce(() => { throw new Error("Widget failed"); });
    const subsession = fakeSubsession("child");

    await expect(showRun(ctx, "planner", subsession, "Plan")).rejects.toThrow("Widget failed");

    expect(subsession.run).not.toHaveBeenCalled();
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
  });
});
