import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createPromptQueue } from "../../../src/prompt.js";
import questionnaire from "../../../src/questionnaire/index.js";
import { commandContext } from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";
import { capturePrompts } from "../../helpers/prompt.js";

function setup() {
  const recorded = recordExtension({ events: createEventBus() });
  questionnaire(recorded.api);
  const { ctx, ui } = commandContext("/unused");
  const shown = capturePrompts(ui.custom);
  const tool = recorded.tool("questionnaire");
  const ask = (prompt: string) =>
    tool.execute(prompt, { questions: [{ prompt, placeholder: "Your answer" }] }, undefined, undefined, ctx);
  return { pi: recorded.api, ctx, shown, ask };
}

function answer(prompt: string, text: string) {
  return { content: [{ type: "text", text: `Q1: ${prompt}\nA1: ${text}` }], details: null };
}

describe("concurrent questionnaires", () => {
  it("shows them one after the other in the order they were raised when there is a prompt queue", async () => {
    const { pi, ctx, shown, ask } = setup();
    const queue = createPromptQueue(pi, ctx.ui);
    onTestFinished(() => queue.dispose());
    const show = vi.spyOn(queue, "show");

    const first = ask("First question?");
    const second = ask("Second question?");
    expect(show).toHaveBeenCalledTimes(2);

    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.text()).toContain("First question?");
    shown[0]!.done({ questions: ["First question?"], answers: ["One"] });
    expect(await first).toEqual(answer("First question?", "One"));

    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toContain("Second question?");
    shown[1]!.done(null);
    expect(await second).toEqual({
      content: [{ type: "text", text: "User refused to answer the questionnaire." }], details: null,
    });
  });

  it("treats a questionnaire that the queue cancelled as refused", async () => {
    const { pi, ctx, shown, ask } = setup();
    const queue = createPromptQueue(pi, ctx.ui);

    const pending = ask("First question?");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    queue.dispose();

    expect(await pending).toEqual({
      content: [{ type: "text", text: "User refused to answer the questionnaire." }], details: null,
    });
  });

  it("shows them at the same time when there is no prompt queue", async () => {
    const { shown, ask } = setup();

    const first = ask("First question?");
    const second = ask("Second question?");
    await vi.waitFor(() => expect(shown).toHaveLength(2));

    expect(shown.map((prompt) => prompt.closed)).toEqual([false, false]);
    shown[1]!.done({ questions: ["Second question?"], answers: ["Two"] });
    shown[0]!.done({ questions: ["First question?"], answers: ["One"] });
    expect(await first).toEqual(answer("First question?", "One"));
    expect(await second).toEqual(answer("Second question?", "Two"));
  });
});
