import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";

export const PROMPT_EVENT = "surgent:prompts";

type PromptComponent = Component & { dispose?(): void };

export type PromptFactory<Result> = (
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  done: (result: Result) => void,
) => PromptComponent | Promise<PromptComponent>;

export interface PromptOptions {
  label?: string;
  signal?: AbortSignal;
}

export interface PromptQueue {
  show<Result>(
    factory: PromptFactory<Result>,
    options?: PromptOptions,
  ): Promise<Result | undefined>;
  dispose(): void;
}

class LabeledPrompt implements Component, Focusable {
  constructor(
    private readonly inner: PromptComponent,
    private readonly header: string,
  ) {}

  get focused(): boolean {
    return "focused" in this.inner && this.inner.focused === true;
  }

  set focused(value: boolean) {
    if ("focused" in this.inner) this.inner.focused = value;
  }

  render(width: number): string[] {
    return [truncateToWidth(this.header, width, "…"), ...this.inner.render(width)];
  }

  handleInput(data: string) {
    this.inner.handleInput?.(data);
  }

  invalidate() {
    this.inner.invalidate();
  }

  dispose() {
    this.inner.dispose?.();
  }
}

export function createPromptQueue(pi: ExtensionAPI, ui: ExtensionUIContext): PromptQueue {
  const waiting: Array<() => Promise<void>> = [];
  const cancels = new Set<() => void>();
  let busy = false;
  let active = true;

  const advance = () => {
    const next = busy ? undefined : waiting.shift();
    if (!next) return;
    busy = true;
    void next().finally(() => {
      busy = false;
      advance();
    });
  };

  const queue: PromptQueue = {
    show<Result>(factory: PromptFactory<Result>, options: PromptOptions = {}) {
      const { label, signal } = options;
      if (!active || signal?.aborted) return Promise.resolve(undefined);

      const result = Promise.withResolvers<Result | undefined>();
      let close: ((value: undefined) => void) | undefined;

      const present = async () => {
        try {
          const shown = await ui.custom<Result | undefined>(
            async (tui, theme, keybindings, done) => {
              close = done;
              const component = await factory(tui, theme, keybindings, done);
              if (!label) return component;
              return new LabeledPrompt(component, ` ${theme.fg("accent", theme.bold(label))}`);
            },
          );
          result.resolve(shown);
        } catch (error) {
          result.reject(error);
        } finally {
          signal?.removeEventListener("abort", cancel);
          cancels.delete(cancel);
        }
      };
      const cancel = () => {
        const index = waiting.indexOf(present);
        if (index >= 0) waiting.splice(index, 1);
        signal?.removeEventListener("abort", cancel);
        cancels.delete(cancel);
        result.resolve(undefined);
        close?.(undefined);
      };

      signal?.addEventListener("abort", cancel, { once: true });
      cancels.add(cancel);
      waiting.push(present);
      advance();
      return result.promise;
    },
    dispose() {
      active = false;
      unsubscribe();
      for (const cancel of [...cancels]) cancel();
    },
  };

  const unsubscribe = pi.events.on(PROMPT_EVENT, (reply) => {
    if (typeof reply === "function") reply(queue);
  });

  return queue;
}

export function findPromptQueue(pi: ExtensionAPI): PromptQueue | undefined {
  let queue: PromptQueue | undefined;
  pi.events.emit(PROMPT_EVENT, (current: PromptQueue) => {
    queue = current;
  });
  return queue;
}

export function showPrompt<Result>(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  factory: PromptFactory<Result>,
): Promise<Result | undefined> {
  const queue = findPromptQueue(pi);
  return queue ? queue.show(factory) : ctx.ui.custom<Result | undefined>(factory);
}
