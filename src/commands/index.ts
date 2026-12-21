import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { showRun } from "./render.js";
import { getPlanCompletions, openRun, parseCommandInput, runPlan } from "./helpers.js";
import { hasActive } from "../subagents/index.js";
import { createStore } from "../subagents/store.js";

const INIT_PROMPT = `Analyze this repository and create or update AGENTS.md in its root. This file gives future coding agents concise, project-specific instructions.

Use only facts verified in repository files. Include build, lint, type-check, and test commands, focused test commands when available, architecture and important directories, coding conventions, and project-specific gotchas. Check existing AGENTS.md and other instruction files such as CLAUDE.md, .cursor/rules, .cursorrules, and .github/copilot-instructions.md. Preserve valid existing guidance and reference related files instead of duplicating them. Do not blindly replace AGENTS.md. Write the file, then briefly report what changed.`;

export default function (pi: ExtensionAPI) {
  let cwd = "";
  let pid = "";

  const refuse = (ctx: ExtensionContext, name: string): boolean => {
    if (ctx.isIdle() && !hasActive(pi)) return false;
    ctx.ui.notify(
      `/${name} cannot start now. Run it again once the main agent and all subagents have finished`,
      "warning",
    );
    return true;
  };

  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.cwd;
    pid = ctx.sessionManager.getSessionId();
  });

  pi.registerCommand("init", {
    description: "Create or update project AGENTS.md instructions",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/init requires interactive UI", "error");
        return;
      }
      if (refuse(ctx, "init")) return;

      const subsession = await openRun(pi, ctx, createStore(ctx.cwd), "documenter");
      if (!subsession) return;
      try {
        const result = await showRun(ctx, "documenter", subsession, INIT_PROMPT);
        if (result.outcome === "done") {
          ctx.ui.notify("AGENTS.md initialization finished", "info");
        } else if (result.outcome === "aborted") {
          ctx.ui.notify("AGENTS.md initialization stopped", "warning");
        } else {
          ctx.ui.notify(result.output, "error");
        }
      } finally {
        await subsession.dispose();
      }
    },
  });

  pi.registerCommand("plan", {
    description: `[empty|<plan-id>|<request>] - Resume or start a 'plan' background session. Leave empty to list saved plans`,
    getArgumentCompletions: (prefix) => {
      if (!cwd || !pid) return null;
      return getPlanCompletions(cwd, pid, prefix);
    },
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify(`/plan requires interactive UI`, "error");
        return;
      }
      if (refuse(ctx, "plan")) return;

      await runPlan(pi, ctx, parseCommandInput(args));
    },
  });
}
