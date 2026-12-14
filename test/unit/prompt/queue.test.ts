import { createEventBus, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type Focusable } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createPromptQueue, findPromptQueue, showPrompt, type PromptFactory } from "../../../src/prompt.js";
import { recordExtension } from "../../helpers/extension.js";
import { capturePrompts } from "../../helpers/prompt.js";

function setup() {
  const extension = recordExtension({ events: createEventBus() });
  const custom = vi.fn<ExtensionUIContext["custom"]>();
  const shown = capturePrompts(custom);
  const ui = { custom } as unknown as ExtensionUIContext;
  return { pi: extension.api, ui, custom, shown };
}

function prompt(text: string) {
  const component = {
    focused: false,
    render: vi.fn(() => [text]),
    handleInput: vi.fn<(data: string) => void>(),
    invalidate: vi.fn(),
    dispose: vi.fn(),
  } satisfies Component & Focusable & { dispose(): void };
  const factory = vi.fn<PromptFactory<string>>(() => component);
  return { component, factory };
}

describe("prompt queue order", () => {
  it("shows prompts one at a time in the order they were raised", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const prompts = [prompt("first"), prompt("second"), prompt("third")];

    const results = prompts.map((item) => queue.show(item.factory));
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(prompts.map((item) => item.factory.mock.calls.length)).toEqual([1, 0, 0]);
    expect(shown[0]!.text()).toBe("first");

    shown[0]!.done("one");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toBe("second");
    expect(prompts[2]!.factory).not.toHaveBeenCalled();

    shown[1]!.done("two");
    await vi.waitFor(() => expect(shown).toHaveLength(3));
    shown[2]!.done("three");

    expect(await Promise.all(results)).toEqual(["one", "two", "three"]);
  });

  it("shows a prompt that is raised after the queue emptied", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const first = queue.show(prompt("first").factory);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    shown[0]!.done("one");
    expect(await first).toBe("one");

    const second = queue.show(prompt("second").factory);
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    shown[1]!.done("two");
    expect(await second).toBe("two");
  });

  it("rejects a prompt whose UI fails and shows the next one", async () => {
    const { pi, ui, custom, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const failure = new Error("Custom UI unavailable");
    custom.mockRejectedValueOnce(failure);

    const first = queue.show(prompt("first").factory);
    const second = queue.show(prompt("second").factory);

    await expect(first).rejects.toBe(failure);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.text()).toBe("second");
    shown[0]!.done("two");
    expect(await second).toBe("two");
  });
});

describe("prompt cancellation", () => {
  it("resolves a queued prompt as empty without showing it", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const controller = new AbortController();
    const [first, second, third] = [prompt("first"), prompt("second"), prompt("third")];

    const results = [
      queue.show(first.factory),
      queue.show(second.factory, { signal: controller.signal }),
      queue.show(third.factory),
    ];
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    controller.abort();

    expect(await results[1]).toBeUndefined();
    expect(shown).toHaveLength(1);
    shown[0]!.done("one");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toBe("third");
    expect(second.factory).not.toHaveBeenCalled();
    shown[1]!.done("three");
    expect(await Promise.all(results)).toEqual(["one", undefined, "three"]);
  });

  it("closes the prompt on screen, resolves it as empty, and shows the next one", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const controller = new AbortController();
    const first = prompt("first");

    const results = [queue.show(first.factory, { signal: controller.signal }), queue.show(prompt("second").factory)];
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    controller.abort();

    expect(await results[0]).toBeUndefined();
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[0]!.closed).toBe(true);
    expect(first.component.dispose).toHaveBeenCalledOnce();
    shown[1]!.done("two");
    expect(await results[1]).toBe("two");
  });

  it("does not show a prompt whose signal is already aborted", async () => {
    const { pi, ui, custom } = setup();
    const queue = createPromptQueue(pi, ui);
    const controller = new AbortController();
    controller.abort();
    expect(await queue.show(prompt("first").factory, { signal: controller.signal })).toBeUndefined();
    expect(custom).not.toHaveBeenCalled();
  });

  it("keeps the answer of a prompt whose signal aborts after it was answered", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const controller = new AbortController();
    const first = queue.show(prompt("first").factory, { signal: controller.signal });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    shown[0]!.done("one");
    expect(await first).toBe("one");
    controller.abort();

    const second = queue.show(prompt("second").factory);
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    shown[1]!.done("two");
    expect(await second).toBe("two");
  });
});

describe("prompt labels", () => {
  it("adds the label as a header line above a labeled prompt", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    void queue.show(prompt("body").factory, { label: "scout::auth_module_survey" });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.text()).toBe(" scout::auth_module_survey\nbody");
    expect(stripTerminalSequences(shown[0]!.component.render(12)[0]!)).toBe(" scout::aut…");
  });

  it("forwards input, focus, invalidation, and disposal to a labeled prompt", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const { component, factory } = prompt("body");
    const result = queue.show(factory, { label: "scout::auth_module_survey" });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    const wrapper = shown[0]!.component as Component & Focusable;

    wrapper.handleInput!("x");
    wrapper.focused = true;
    wrapper.invalidate();

    expect(component.handleInput).toHaveBeenCalledWith("x");
    expect(component.focused).toBe(true);
    expect(wrapper.focused).toBe(true);
    expect(component.invalidate).toHaveBeenCalledOnce();
    shown[0]!.done("answer");
    expect(await result).toBe("answer");
    expect(component.dispose).toHaveBeenCalledOnce();
  });

  it("shows a prompt without a label as the component itself", async () => {
    const { pi, ui, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const { component, factory } = prompt("body");
    void queue.show(factory);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.component).toBe(component);
  });
});

describe("prompt queue lookup", () => {
  it("is found through the event bus until it is disposed", () => {
    const { pi, ui } = setup();
    expect(findPromptQueue(pi)).toBeUndefined();
    const queue = createPromptQueue(pi, ui);
    expect(() => pi.events.emit("surgent:prompts", "not a callback")).not.toThrow();
    expect(findPromptQueue(pi)).toBe(queue);
    queue.dispose();
    expect(findPromptQueue(pi)).toBeUndefined();
  });

  it("resolves every open prompt as empty when it is disposed and shows none afterwards", async () => {
    const { pi, ui, custom, shown } = setup();
    const queue = createPromptQueue(pi, ui);
    const second = prompt("second");
    const results = [queue.show(prompt("first").factory), queue.show(second.factory)];
    await vi.waitFor(() => expect(shown).toHaveLength(1));

    queue.dispose();

    expect(await Promise.all(results)).toEqual([undefined, undefined]);
    expect(shown[0]!.closed).toBe(true);
    expect(second.factory).not.toHaveBeenCalled();
    expect(await queue.show(prompt("third").factory)).toBeUndefined();
    expect(custom).toHaveBeenCalledOnce();
  });
});

describe("showPrompt", () => {
  it("shows the prompt through the queue when there is one", async () => {
    const { pi, ui, shown } = setup();
    createPromptQueue(pi, ui);
    const direct = vi.fn<ExtensionUIContext["custom"]>();
    const ctx = { ui: { custom: direct } } as unknown as ExtensionContext;

    const first = showPrompt(pi, ctx, prompt("first").factory);
    const second = showPrompt(pi, ctx, prompt("second").factory);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    shown[0]!.done("one");
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    shown[1]!.done("two");

    expect(await Promise.all([first, second])).toEqual(["one", "two"]);
    expect(direct).not.toHaveBeenCalled();
  });

  it("shows the prompt with the context's own UI when there is no queue", async () => {
    const { pi, custom, ui } = setup();
    const ctx = { ui } as unknown as ExtensionContext;
    const { factory } = prompt("first");
    custom.mockResolvedValueOnce("answer");
    expect(await showPrompt(pi, ctx, factory)).toBe("answer");
    expect(custom).toHaveBeenCalledExactlyOnceWith(factory);
  });
});
