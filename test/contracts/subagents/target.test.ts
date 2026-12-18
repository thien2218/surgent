import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findPromptQueue } from "../../../src/prompt.js";
import { capturePrompts, PROMPT_THEME } from "../../helpers/prompt.js";
import { holdResponse, registerSetup, routeResponses, type SetupOptions } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

type Factory = (tui: TUI, theme: typeof PROMPT_THEME) => Component;

const KEYS = { toggle: "\x1b\x13", up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b", stop: "\x04" };
const RULE = "─".repeat(100);
const SELECT_HINTS = "↑↓ move · enter open · ctrl+d stop · esc back";
const REFUSAL = 'Extension command "/permissions" cannot be queued. Use prompt() or execute the command when not streaming.';

function tasks(...names: string[]) {
  return names.map((name) => ({ name, agent: "worker", task: `Task ${name}` }));
}

async function setup(names: string[], options: SetupOptions = {}) {
  const fixture = await registerSetup(options);
  const shown = capturePrompts(fixture.ui.custom);
  routeResponses(fixture.faux, Object.fromEntries(names.map((name) => [`Task ${name}`, [holdResponse().response]])));
  if (names.length > 0) await fixture.call("subagents", { tasks: tasks(...names) });

  const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  const open = () => shown.filter((dialog) => !dialog.closed);
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      open().at(-1)!.component.handleInput?.(key);
      await tick();
    }
  };
  const toggle = async () => {
    await fixture.extension.shortcut("ctrl+alt+s").handler(fixture.ctx);
    await tick();
  };
  const widget = () => {
    const factory = fixture.ui.setWidget.mock.calls.at(-1)?.[1] as Factory | undefined;
    if (typeof factory !== "function") throw new Error("No widget is set");
    return factory(fixture.tui, PROMPT_THEME).render(68).map((line) => stripTerminalSequences(line).trimEnd());
  };
  const dialog = (index: number) => shown[index]!.text().split("\n").map((line) => line.trimEnd());
  const idle = (name: string) => vi.waitFor(async () => {
    expect(await fixture.call("subagents", { list: true })).toContain(`worker::${name} idle`);
  });
  return { ...fixture, shown, tick, open, press, toggle, widget, dialog, idle };
}

function marked(lines: string[]): string[] {
  return lines.filter((line) => line.startsWith(" ▸ ")).map((line) => line.split(/\s+/)[3]!);
}

describe("selecting a subagent", () => {
  it("registers ctrl+alt+s, which does nothing while no subagent is active", async () => {
    const { toggle, ui, extension } = await setup([]);
    expect(extension.shortcut("ctrl+alt+s").description).toBe("Select a subagent to steer");
    await toggle();
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it("highlights the first row and shows the editor's draft in a dialog", async () => {
    const { toggle, ui, shown, widget, dialog } = await setup(["one", "two"]);
    ui.getEditorText.mockReturnValue("then update the changelog");
    expect(widget()[0]).toContain("ctrl+alt+s select ──");

    await toggle();

    expect(shown).toHaveLength(1);
    expect(dialog(0)).toEqual([RULE, "❯ then update the changelog", RULE]);
    const lines = widget();
    expect(lines[0]).toBe(`── subagents ────── ${SELECT_HINTS} ──`);
    expect(lines.slice(1).map((line) => line.slice(0, 16))).toEqual([" ▸ ● worker::one", "   ● worker::two"]);
  });

  it("moves the highlight with the arrow keys, wraps at both ends, and ignores other keys", async () => {
    const { toggle, press, shown, widget, tui } = await setup(["one", "two", "three"]);
    await toggle();
    widget();
    vi.mocked(tui.requestRender).mockClear();

    await press(KEYS.down);
    expect(marked(widget())).toEqual(["worker::two"]);
    expect(tui.requestRender).toHaveBeenCalledOnce();
    await press(KEYS.down, KEYS.down);
    expect(marked(widget())).toEqual(["worker::one"]);
    await press(KEYS.up);
    expect(marked(widget())).toEqual(["worker::three"]);

    await press("a", "\t", "\x7f", "\x1b[C", "/");
    expect(marked(widget())).toEqual(["worker::three"]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.closed).toBe(false);
  });

  it("returns to normal with Esc and with ctrl+alt+s, and leaves the subagents running", async () => {
    const { toggle, press, shown, widget, call, sendMessage, ui } = await setup(["one"]);
    ui.getEditorText.mockReturnValue("draft");
    await toggle();
    await press(KEYS.escape);
    expect(shown[0]!.closed).toBe(true);
    expect(marked(widget())).toEqual([]);
    expect(widget()[0]).toContain("ctrl+alt+s select ──");

    await toggle();
    expect(shown).toHaveLength(2);
    expect(shown[1]!.text()).toContain("❯ draft");
    await press(KEYS.toggle);
    expect(shown[1]!.closed).toBe(true);
    expect(marked(widget())).toEqual([]);

    expect(await call("subagents", { list: true })).toBe("worker::one running");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(ui.getEditorText).toHaveBeenCalledTimes(2);
  });

  it("stops the highlighted subagent with ctrl+d and keeps selecting while another is active", async () => {
    const { toggle, press, shown, widget, idle, call, sendMessage, ui } = await setup(["one", "two"]);
    await toggle();
    await press(KEYS.down, KEYS.stop);
    await idle("two");

    expect(await call("subagents", { list: true })).toBe("worker::one running\nworker::two idle");
    expect(marked(widget())).toEqual(["worker::one"]);
    expect(shown[0]!.closed).toBe(false);

    await press(KEYS.stop);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(shown[0]!.closed).toBe(true);
    expect(ui.setWidget).toHaveBeenLastCalledWith("subagents", undefined);
    expect(ui.notify).not.toHaveBeenCalled();
    const [message, options] = sendMessage.mock.calls[0]!;
    expect(message.content).toBe([
      "Subagents finished (2)", '<subagent name="worker::one" outcome="aborted by user">\nNo output\n</subagent>', '<subagent name="worker::two" outcome="aborted by user">\nNo output\n</subagent>',
    ].join("\n\n"));
    expect(message.details).toMatchObject([{ stopCause: "user" }, { stopCause: "user" }]);
    expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  });

  it("moves the highlight to the next row when the highlighted subagent becomes idle", async () => {
    const { toggle, press, widget, idle, call, shown } = await setup(["one", "two", "three"]);
    await toggle();
    await press(KEYS.down);
    await call("steer", { name: "two", stop: true });
    await idle("two");
    expect(marked(widget())).toEqual(["worker::three"]);

    await call("steer", { name: "one", stop: true });
    await idle("one");
    expect(marked(widget())).toEqual(["worker::three"]);
    expect(shown[0]!.closed).toBe(false);
  });

  it("does nothing outside the TUI", async () => {
    const { toggle, ui } = await setup(["one"], { runMode: "rpc" });
    await toggle();
    expect(ui.custom).not.toHaveBeenCalled();
  });
});

describe("steer target", () => {
  async function target(names: string[], row = 0) {
    const fixture = await setup(names);
    await fixture.toggle();
    await fixture.press(...Array.from({ length: row }, () => KEYS.down), KEYS.enter);
    return fixture;
  }

  it("opens the highlighted subagent with its activity and an empty editor on top of the selecting dialog", async () => {
    const { ui, shown, widget, dialog, open } = await target(["one", "two"], 1);
    expect(ui.getEditorText).toHaveBeenCalledOnce();
    expect(shown).toHaveLength(2);
    expect(open()).toHaveLength(2);
    expect(dialog(1)).toEqual([RULE, "❯", RULE]);

    const lines = widget();
    expect(lines[0]).toBe(`── worker::two ${"─".repeat(27)} ctrl+d stop · esc back ──`);
    expect(lines[1]).toMatch(/^ {3}● running {7}0%\/10K · \$0\.000 · 00:0\d$/);
    expect(lines.slice(2)).toEqual(["     task        Task two"]);
  });

  it("sends the dialog's text to the target and reports it to the main agent only with the result", async () => {
    const { press, widget, dialog, sendMessage, shown, call } = await target(["one"]);
    const steered = (text: string) => vi.waitFor(() => expect(widget().at(-1)).toBe(`     steer       ${text}`));

    await press(..."also cover the logout path", KEYS.enter);
    await steered("also cover the logout path");
    expect(widget().slice(2)).toEqual(["     task        Task one", "     steer       also cover the logout path"]);
    expect(dialog(1)).toEqual([RULE, "❯", RULE]);
    expect(shown.map((item) => item.closed)).toEqual([false, false]);

    await press(..."!ls", KEYS.enter);
    await steered("!ls");
    expect(await call("subagents", { list: true })).toBe("worker::one running");
    expect(sendMessage).not.toHaveBeenCalled();

    await call("steer", { name: "one", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0]![0]).toMatchObject({
      customType: "subagents",
      content: [
        "Subagents finished (1)", "",
        '<subagent name="worker::one" outcome="aborted">',
        "User steered:", "- also cover the logout path", "- !ls", "",
        "No output", "</subagent>",
      ].join("\n"),
      details: [{ name: "one", agent: "worker", outcome: "aborted", stopCause: "agent", usage: expect.any(Object) }],
    });
  });

  it("shows a notice and reports nothing when the subagent's session refuses the text", async () => {
    const { press, widget, ui, sendMessage, open } = await target(["one"]);
    await press(..."/permissions", KEYS.enter);
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledOnce());
    expect(ui.notify).toHaveBeenCalledWith(`worker::one: ${REFUSAL}`, "warning");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(widget().slice(2)).toEqual(["     task        Task one"]);
    expect(open()).toHaveLength(2);
  });

  it("sends nothing at Enter without text and leaves keys that are not the widget's to the editor", async () => {
    const { press, dialog, sendMessage, widget } = await target(["one", "two"]);
    await press(KEYS.enter, KEYS.down, KEYS.up, "a", "b", "\x7f");
    expect(dialog(1)[1]).toBe("❯ a");
    expect(widget()[0]).toContain("── worker::one ─");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("goes one state back at a time with Esc, highlighting the subagent that was the target", async () => {
    const { press, shown, widget, call, sendMessage } = await target(["one", "two"], 1);

    await press(KEYS.escape);
    expect(shown.map((item) => item.closed)).toEqual([false, true]);
    expect(marked(widget())).toEqual(["worker::two"]);

    await press(KEYS.escape);
    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(marked(widget())).toEqual([]);
    expect(await call("subagents", { list: true })).toBe("worker::one running\nworker::two running");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("returns to normal with ctrl+alt+s and closes both dialogs", async () => {
    const { press, shown, widget } = await target(["one"]);
    await press(KEYS.toggle);
    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(widget()[0]).toContain("ctrl+alt+s select ──");
  });

  it("discards the text left in the dialog and opens the next target with an empty editor", async () => {
    const { press, shown, dialog, sendMessage } = await target(["one"]);
    await press(..."half a thought");
    expect(dialog(1)[1]).toBe("❯ half a thought");
    await press(KEYS.escape, KEYS.enter);
    expect(shown).toHaveLength(3);
    expect(dialog(2)).toEqual([RULE, "❯", RULE]);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("stops the target with ctrl+d, returns to normal, and names the outcome in a notice", async () => {
    const { press, shown, widget, idle, ui, call } = await target(["one", "two"]);
    await press(KEYS.stop);
    await idle("one");

    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("worker::one: aborted by user", "info");
    expect(widget()).toHaveLength(2);
    expect(widget()[1]).toMatch(/^ {3}● worker::two/);
    expect(await call("subagents", { list: true })).toBe("worker::one idle\nworker::two running");
  });

  it("returns to normal with a notice when the target finishes on its own", async () => {
    const fixture = await setup([]);
    const { faux, call, toggle, press, shown, ui, idle, widget } = fixture;
    const gate = Promise.withResolvers<void>();
    routeResponses(faux, {
      "Task one": [async () => {
        await gate.promise;
        return fauxAssistantMessage("Answer");
      }],
      "Task two": [holdResponse().response],
    });
    await call("subagents", { tasks: tasks("one", "two") });
    await toggle();
    await press(KEYS.enter);
    expect(widget()[0]).toContain("── worker::one ─");

    gate.resolve();
    await idle("one");
    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("worker::one: done", "info");
    expect(widget()[0]).toContain("── subagents ─");
  });

  it("stays open when another subagent becomes idle", async () => {
    const { call, idle, open, widget, ui } = await target(["one", "two"]);
    await call("steer", { name: "two", stop: true });
    await idle("two");
    expect(open()).toHaveLength(2);
    expect(widget()[0]).toContain("── worker::one ─");
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("keeps the dialogs under a prompt and applies a state change that happens meanwhile", async () => {
    const { extension, shown, tick, call, idle, ui } = await target(["one", "two"]);
    const answer = findPromptQueue(extension.api)!.show<string>(() => ({ render: () => ["Allow?"], invalidate() {} }));
    await tick();
    expect(shown).toHaveLength(3);
    expect(shown.map((item) => item.closed)).toEqual([false, false, false]);

    await call("steer", { name: "one", stop: true });
    await idle("one");
    expect(shown.map((item) => item.closed)).toEqual([true, true, false]);
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith("worker::one: aborted", "info");

    shown[2]!.done("yes");
    expect(await answer).toBe("yes");
  });

  it("closes the dialogs when the session shuts down", async () => {
    const { shown, shutdown, tick, ui } = await target(["one"]);
    await shutdown();
    await tick();
    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(ui.notify).not.toHaveBeenCalled();
  });
});
