import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  ActionSelectList,
  type ActionSelectOption,
  type ActionSelectResult,
} from "../ui/components/action-select-list.js";
import { ScrollableView } from "../ui/components/scrollable-view.js";
import { describeError } from "../subagents/format.js";
import type { RunResult, Subsession } from "../subagents/types.js";
import { renderTarget, showTarget } from "../subagents/widget.js";
import type { LoopAction } from "./types.js";

function mapActionResult(result: ActionSelectResult): LoopAction {
  if (result.type === "input") {
    return { kind: "feedback", feedback: result.value };
  }
  if (result.value === "open") {
    return { kind: "open" };
  }
  if (result.value === "save") {
    return { kind: "save" };
  }
  return { kind: "forward" };
}

export async function showPlanUi(
  ctx: ExtensionCommandContext,
  output: string,
  outputPath: string | null,
): Promise<LoopAction> {
  const markdown = output.trim().length > 0 ? output : "_No planner output yet._";
  const options: ActionSelectOption[] = [{ value: "forward", label: "Implement this plan" }];
  if (outputPath) {
    options.push({ value: "open", label: "Open plan in external editor" });
  }
  options.push({ value: "save", label: "Save and exit" });

  return ctx.ui.custom<LoopAction>((tui, theme, keybindings, done) => {
    const actionSelectList = new ActionSelectList(tui, keybindings, theme, {
      title: "What should surgent do next?",
      options,
      placeholder: "Feedback for planner agent",
    });
    actionSelectList.onSubmit = (result) => done(mapActionResult(result));
    actionSelectList.onCancel = () => done({ kind: "discard" });

    const scrollableView = new ScrollableView(tui, theme, { markdown, input: actionSelectList });
    scrollableView.focused = true;
    scrollableView.onCancel = () => done({ kind: "discard" });

    return scrollableView;
  });
}

export async function showRun(
  ctx: ExtensionCommandContext,
  agent: string,
  subsession: Subsession,
  input: string,
): Promise<RunResult> {
  let close: (() => void) | undefined;
  try {
    ctx.ui.setWidget(agent, (tui, theme) => {
      const timer = setInterval(() => tui.requestRender(), 1000);
      const unsubscribe = subsession.subscribe(() => tui.requestRender());
      return {
        render(width: number) {
          const activity = subsession.activity();
          return renderTarget(agent, "ctrl+d stop", activity, Date.now(), width, theme);
        },
        invalidate() {},
        dispose() {
          clearInterval(timer);
          unsubscribe();
        },
      };
    });
    close = showTarget(
      ctx.ui,
      (key) => {
        if (!matchesKey(key, "ctrl+d")) return false;
        void subsession.abort();
        return true;
      },
      (text) => {
        subsession.steer(text).catch((error) => {
          ctx.ui.notify(`${agent}: ${describeError(error)}`, "warning");
        });
      },
    );
    return await subsession.run(input);
  } finally {
    close?.();
    ctx.ui.setWidget(agent, undefined);
  }
}
