import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createAgentSession, initTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import commands from "../../../src/commands/index.js";
import { createPromptQueue } from "../../../src/prompt.js";
import { capturePrompts, PROMPT_THEME } from "../../helpers/prompt.js";
import { fauxSessions, holdResponse, subagentsSetup, userTexts } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
beforeAll(() => { initTheme("dark", false); });
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

type Factory = (tui: TUI, theme: typeof PROMPT_THEME) => Component;

const KEYS = { enter: "\r", stop: "\x04", save: ["\t", "\x1b[B", "\x1b[B", "\r"] };

async function setup() {
  const fixture = await subagentsSetup({ mode: "restricted", hasUI: true });
  for (const agent of ["planner", "documenter"]) {
    await writeFile(
      join(fixture.local, `${agent}.md`),
      `---\ndescription: Test ${agent}\ntools: [read, write]\n---\nTest ${agent} instructions\n`,
    );
  }
  await mkdir(join(fixture.cwd, ".pi", "plans"));
  const created = await fauxSessions(fixture.runtime);
  const shown = capturePrompts(fixture.ui.custom);
  const prompts = createPromptQueue(fixture.extension.api, fixture.ctx.ui);
  onTestFinished(() => prompts.dispose());
  commands(fixture.extension.api);

  const run = (name: "init" | "plan", input = "") =>
    fixture.extension.command(name).handler(input, fixture.ctx as unknown as ExtensionCommandContext);
  const widget = (agent: string) => {
    const call = fixture.ui.setWidget.mock.calls.findLast(([key, factory]) => key === agent && factory !== undefined);
    if (!call) throw new Error(`No ${agent} widget is set`);
    const component = (call[1] as Factory)(fixture.tui, PROMPT_THEME);
    onTestFinished(() => (component as Component & { dispose?(): void }).dispose?.());
    return component.render(68).map((line) => stripTerminalSequences(line).trimEnd());
  };
  const press = (index: number, ...keys: string[]) => {
    for (const key of keys) shown[index]!.component.handleInput?.(key);
  };
  const target = join(fixture.cwd, "note.txt");
  const write = () => fauxAssistantMessage(fauxToolCall("write", { path: target, content: "text" }), { stopReason: "toolUse" });
  const stored = async () => JSON.parse(await readFile(join(fixture.cwd, ".pi", "subsessions.json"), "utf8"));
  const notices = () => fixture.ui.notify.mock.calls.filter(([message]) => !message.startsWith("tree-sitter grammar"));
  return { ...fixture, created, shown, run, widget, press, target, write, stored, notices };
}

describe("/plan on the subsession core", () => {
  it("shows the run, queues its prompt under the agent name, steers it by typed text, and reviews the plan", async () => {
    const { run, faux, shown, widget, press, write, stored, created, cwd, ui, notices } = await setup();
    let seen: string[] = [];
    const plan: FauxResponseFactory = (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("# Plan: Cache changes\n\nSteps");
    };
    faux.setResponses([write(), plan]);

    const pending = run("plan", "Plan the cache");
    await vi.waitFor(() => expect(shown).toHaveLength(2));

    expect(shown[1]!.text().split("\n")[0]).toBe(" planner");
    expect(shown[1]!.text()).toContain("note.txt");
    const waiting = widget("planner");
    expect(waiting[0]).toBe("── planner ────────────────────────────────────────── ctrl+d stop ──");
    expect(waiting[1]).toMatch(/^ {3}○ waiting {5}/);
    expect(waiting.slice(2).map((line) => line.split(/\s+/)[1])).toEqual(["task", "write"]);

    press(0, ..."Also cover token rotation", KEYS.enter);
    await vi.waitFor(() => expect(widget("planner").at(-1)).toBe("     steer       Also cover token rotation"));
    shown[1]!.done({ allowed: true });
    await vi.waitFor(() => expect(shown).toHaveLength(3));

    expect(seen).toEqual(["Plan the cache", "Also cover token rotation"]);
    expect(shown[0]!.closed).toBe(true);
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
    expect(shown[2]!.text()).toContain("Steps");
    press(2, ...KEYS.save);
    await pending;

    const id = created.sessions[0]!.sessionId;
    expect((await stored())[id]).toMatchObject({ agent: "planner", by: "user", name: "cache_changes" });
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("# Plan: Cache changes\n\nSteps\n");
    expect(notices()).toEqual([[expect.stringContaining(`/plan ${id}`), "info"]]);
  });

  it("stops on ctrl+d without a review, and resumes the stopped plan with its conversation", async () => {
    const { run, faux, shown, press, stored, created, cwd, notices } = await setup();
    const held = holdResponse("Half a plan");
    faux.setResponses([held.response]);

    const pending = run("plan", "Plan the cache");
    await held.started;
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    press(0, KEYS.stop);
    await pending;

    const id = created.sessions[0]!.sessionId;
    expect(shown).toHaveLength(1);
    expect(shown[0]!.closed).toBe(true);
    expect(notices()).toEqual([[`Plan stopped. Resume with '/plan ${id}'`, "info"]]);
    expect((await stored())[id]).toMatchObject({ agent: "planner", by: "user" });
    await expect(readFile(join(cwd, ".pi", "plans", `${id}.md`))).rejects.toMatchObject({ code: "ENOENT" });

    let seen: string[] = [];
    faux.setResponses([(context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("# Plan: Cache changes\n\nSteps");
    }]);
    const resumed = run("plan", id);
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toContain("No planner output yet.");
    press(1, "\t", "\x1b[B", "\x1b[B", "\x1b[B", ..."Continue", KEYS.enter);
    await vi.waitFor(() => expect(shown).toHaveLength(4));

    expect(seen).toEqual(["Plan the cache", "Continue"]);
    expect(shown[3]!.text()).toContain("Steps");
    press(3, ...KEYS.save);
    await resumed;
    expect(created.sessions[1]!.sessionId).toBe(id);
    expect(await readFile(join(cwd, ".pi", "plans", `${id}.md`), "utf8")).toBe("# Plan: Cache changes\n\nSteps\n");
  });
});

describe("/init on the subsession core", () => {
  it("shows the run, queues its prompt under the agent name, and reports the end", async () => {
    const { run, faux, shown, widget, write, target, ui, notices } = await setup();
    faux.setResponses([write(), fauxAssistantMessage("AGENTS.md written")]);

    const pending = run("init");
    await vi.waitFor(() => expect(shown).toHaveLength(2));

    expect(shown[1]!.text().split("\n")[0]).toBe(" documenter");
    expect(widget("documenter")[0]).toBe("── documenter ─────────────────────────────────────── ctrl+d stop ──");
    shown[1]!.done({ allowed: true });
    await pending;

    expect(await readFile(target, "utf8")).toBe("text");
    expect(shown[0]!.closed).toBe(true);
    expect(notices()).toEqual([["AGENTS.md initialization finished", "info"]]);
    expect(ui.setWidget).toHaveBeenLastCalledWith("documenter", undefined);
  });

  it("stops on ctrl+d and closes its open prompt", async () => {
    const { run, faux, shown, press, write, notices } = await setup();
    faux.setResponses([write()]);

    const pending = run("init");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    press(0, KEYS.stop);
    await pending;

    expect(shown.map((item) => item.closed)).toEqual([true, true]);
    expect(notices()).toEqual([["AGENTS.md initialization stopped", "warning"]]);
  });
});
