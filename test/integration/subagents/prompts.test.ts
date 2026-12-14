import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPromptQueue, type PromptFactory } from "../../../src/prompt.js";
import { openSubsession } from "../../../src/subagents/subsession.js";
import { capturePrompts } from "../../helpers/prompt.js";
import { fauxSessions, subagentsSetup } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

async function setup({ queued = true, name = "test_task" }: { queued?: boolean; name?: string | null } = {}) {
  const fixture = await subagentsSetup({ mode: "restricted", hasUI: true });
  await writeFile(
    join(fixture.local, "worker.md"),
    "---\ndescription: Test worker\ntools: [read, write]\n---\nWorker instructions\n",
  );
  await fauxSessions(fixture.runtime);
  const shown = capturePrompts(fixture.ui.custom);
  const prompts = createPromptQueue(fixture.extension.api, fixture.ctx.ui);
  onTestFinished(() => prompts.dispose());

  const request = { ...fixture.request, name: name ?? undefined, prompts: queued ? prompts : undefined };
  const child = await openSubsession(request, fixture.store);
  onTestFinished(() => child.dispose());
  const states: string[] = [];
  child.subscribe(() => {
    const { state } = child.activity();
    if (states.at(-1) !== state) states.push(state);
  });

  const target = join(fixture.cwd, "note.txt");
  const write = () => fauxAssistantMessage(fauxToolCall("write", { path: target, content: "text" }), { stopReason: "toolUse" });
  return { ...fixture, prompts, shown, child, states, target, write };
}

const blocker: PromptFactory<string> = () => ({ render: () => ["main session prompt"], invalidate() {} });

describe("subsession prompts", () => {
  it("sends a prompt to the queue under the subagent's label and is waiting until it is answered", async () => {
    const { child, faux, shown, states, target, write } = await setup();
    faux.setResponses([write(), fauxAssistantMessage("Wrote the note")]);

    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    expect(states).toEqual(["running", "waiting"]);
    expect(shown[0]!.text().split("\n")[0]).toBe(" worker::test_task");
    expect(shown[0]!.text()).toContain("note.txt");
    shown[0]!.done({ allowed: true });
    expect(await pending).toMatchObject({ outcome: "done", output: "Wrote the note" });
    expect(states).toEqual(["running", "waiting", "running"]);
    expect(await readFile(target, "utf8")).toBe("text");
  });

  it("is waiting while its prompt waits behind another prompt", async () => {
    const { child, faux, prompts, shown, states, write } = await setup();
    faux.setResponses([write(), fauxAssistantMessage("Wrote the note")]);
    const main = prompts.show(blocker);
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    const pending = child.run("Task");
    await vi.waitFor(() => expect(states).toEqual(["running", "waiting"]));
    expect(shown).toHaveLength(1);

    shown[0]!.done("answered");
    expect(await main).toBe("answered");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toContain("worker::test_task");
    shown[1]!.done({ allowed: false });
    expect(await pending).toMatchObject({ outcome: "done", output: "Wrote the note" });
    expect(states).toEqual(["running", "waiting", "running"]);
  });

  it("labels the prompt of a subsession without a name with its agent", async () => {
    const { child, faux, shown, write } = await setup({ name: null });
    faux.setResponses([write(), fauxAssistantMessage("Wrote the note")]);
    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.text().split("\n")[0]).toBe(" worker");
    shown[0]!.done({ allowed: true });
    await pending;
  });

  it("shows the prompt directly, without a label or a waiting state, when the request has no queue", async () => {
    const { child, faux, shown, states, target, write } = await setup({ queued: false });
    faux.setResponses([write(), fauxAssistantMessage("Wrote the note")]);

    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    expect(shown[0]!.text()).not.toContain("worker::test_task");
    shown[0]!.done({ allowed: true });
    expect(await pending).toMatchObject({ outcome: "done" });
    expect(states).toEqual(["running"]);
    expect(await readFile(target, "utf8")).toBe("text");
  });
});

describe("subsession abort and interrupt with an open prompt", () => {
  it("closes the prompt on screen and ends the run as aborted", async () => {
    const { child, faux, shown, states, target, write } = await setup();
    faux.setResponses([write()]);

    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    await child.abort();

    expect(await pending).toMatchObject({ outcome: "aborted" });
    expect(shown[0]!.closed).toBe(true);
    expect(states).toEqual(["running", "waiting", "running"]);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a prompt that was still waiting and leaves the prompt on screen open", async () => {
    const { child, faux, prompts, shown, states, write } = await setup();
    faux.setResponses([write()]);
    const main = prompts.show(blocker);
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    const pending = child.run("Task");
    await vi.waitFor(() => expect(states).toEqual(["running", "waiting"]));
    await child.abort();

    expect(await pending).toMatchObject({ outcome: "aborted" });
    expect(states).toEqual(["running", "waiting", "running"]);
    expect(shown[0]!.closed).toBe(false);
    shown[0]!.done("answered");
    expect(await main).toBe("answered");
    expect(shown).toHaveLength(1);
  });

  it("raises prompts again in a run after the abort", async () => {
    const { child, faux, shown, states, target, write } = await setup();
    faux.setResponses([write(), write(), fauxAssistantMessage("Wrote the note")]);
    const first = child.run("First");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    await child.abort();
    await first;

    const second = child.run("Second");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    shown[1]!.done({ allowed: true });

    expect(await second).toMatchObject({ outcome: "done", output: "Wrote the note" });
    expect(states).toEqual(["running", "waiting", "running", "waiting", "running"]);
    expect(await readFile(target, "utf8")).toBe("text");
  });

  it("closes the prompt of an interrupted run and continues with the message", async () => {
    const { child, faux, shown, states, target, write } = await setup();
    faux.setResponses([write(), fauxAssistantMessage("Skipped the note")]);

    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    child.interrupt("Skip the note");

    expect(await pending).toMatchObject({ outcome: "done", output: "Skipped the note" });
    expect(shown[0]!.closed).toBe(true);
    expect(states).toEqual(["running", "waiting", "running"]);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("closes an open prompt when the subsession is disposed", async () => {
    const { child, faux, shown, write } = await setup();
    faux.setResponses([write()]);
    const pending = child.run("Task");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    await child.dispose();
    expect(shown[0]!.closed).toBe(true);
    await pending;
  });
});
