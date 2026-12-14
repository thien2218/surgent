import type { ExtensionUIContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindings, stripTerminalSequences, TUI_KEYBINDINGS, type Component, type TUI } from "@earendil-works/pi-tui";
import { vi, type Mock } from "vitest";

export interface ShownPrompt {
  component: Component & { dispose?(): void };
  closed: boolean;
  done(result: unknown): void;
  text(): string;
}

export const PROMPT_THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
} as unknown as Theme;

export function capturePrompts(custom: Mock<ExtensionUIContext["custom"]>) {
  const shown: ShownPrompt[] = [];
  const tui = { requestRender: vi.fn(), terminal: { rows: 40, columns: 100 } } as unknown as TUI;
  const keybindings = new TuiKeybindings(TUI_KEYBINDINGS) as KeybindingsManager;
  custom.mockImplementation(async <Result>(factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
    const result = Promise.withResolvers<Result>();
    let closed = false;
    const done = (value: unknown) => {
      closed = true;
      result.resolve(value as Result);
    };
    const component = await factory(tui, PROMPT_THEME, keybindings, done);
    if (closed) return result.promise;

    const prompt: ShownPrompt = {
      component, closed, done,
      text: () => stripTerminalSequences(component.render(100).join("\n")),
    };
    shown.push(prompt);
    try {
      return await result.promise;
    } finally {
      prompt.closed = true;
      component.dispose?.();
    }
  });
  return shown;
}
