import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { loadAgentProfiles } from "../agent/storage.js";
import { createPromptQueue } from "../prompt.js";
import {
  createHeldDelivery,
  createLiveDelivery,
  describeOutcome,
  GROUP_TYPE,
  STEER_TYPE,
  steerMessage,
} from "./delivery.js";
import { describeError, formatLabel } from "./format.js";
import { createPool } from "./pool.js";
import { createStore } from "./store.js";
import { openSubsession } from "./subsession.js";
import { createTools, renderGroup, renderSteer } from "./tools.js";
import type { Member, PanelAction, Runtime, Subagent } from "./types.js";
import {
  claim,
  reduce,
  renderList,
  renderTarget,
  SELECT_KEY,
  showSelecting,
  showTarget,
  TARGET_HINTS,
} from "./widget.js";

const ACTIVE_EVENT = "surgent:subagents:active";
const ACTIVITY_EVENT = "surgent:subagents:activity";
const WIDGET_KEY = "subagents";
const REFRESH_INTERVAL = 1000;
const SIGNALS = ["SIGTERM", "SIGHUP"] as const;

interface PanelView {
  toggle(): void;
  detach(): void;
}

interface Session extends PanelView {
  runtime: Runtime;
}

function showPanel(pi: ExtensionAPI, ctx: ExtensionContext, runtime: Runtime): PanelView {
  const { pool } = runtime;
  const { ui } = ctx;
  let tui: TUI | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let rows = pool.list();
  let closeSelecting: (() => void) | undefined;
  let closeTarget: (() => void) | undefined;
  let attached = true;

  const findTarget = (subagents: readonly Subagent[]) => {
    const { panel } = runtime;
    if (panel.mode !== "target") return undefined;
    return subagents.find((subagent) => subagent.name === panel.name);
  };
  const draw = (width: number, theme: Theme): string[] => {
    const { panel } = runtime;
    const subagents = pool.list();
    const target = findTarget(subagents);
    if (target) {
      const label = formatLabel(target.agent, target.name);
      return renderTarget(label, TARGET_HINTS, target, Date.now(), width, theme);
    }
    const highlight = panel.mode === "normal" ? undefined : panel.name;
    return renderList(subagents, highlight, Date.now(), width, theme);
  };

  const hide = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    tui = undefined;
    ui.setWidget(WIDGET_KEY, undefined);
  };
  const refresh = () => {
    if (pool.list().length === 0) return hide();
    if (timer) return tui?.requestRender();

    timer = setInterval(() => tui?.requestRender(), REFRESH_INTERVAL);
    ui.setWidget(WIDGET_KEY, (owner, theme) => {
      tui = owner;
      return { render: (width) => draw(width, theme), invalidate() {} };
    });
  };

  const send = async (text: string) => {
    const target = findTarget(pool.list());
    if (!target) return;
    try {
      await pool.steer(target.name, text);
    } catch (error) {
      const label = formatLabel(target.agent, target.name);
      if (attached) ui.notify(`${label}: ${describeError(error)}`, "warning");
      return;
    }
    if (!attached) return;
    pi.sendMessage(
      { customType: STEER_TYPE, content: steerMessage(target, text), display: true },
      { deliverAs: "steer" },
    );
  };
  const handleKey = (key: string): boolean => {
    const { panel } = runtime;
    if (panel.mode === "normal") return false;
    const claimed = claim(panel, key);
    if (claimed === undefined) return false;
    if (claimed === "stop") pool.stop(panel.name, "user");
    else apply(claimed, pool.list());
    return true;
  };
  const apply = (action: PanelAction, active: readonly Subagent[]) => {
    runtime.panel = reduce(runtime.panel, action, active);
    const { mode } = runtime.panel;
    if (mode !== "target") {
      closeTarget?.();
      closeTarget = undefined;
    }
    if (mode === "normal") {
      closeSelecting?.();
      closeSelecting = undefined;
    } else {
      closeSelecting ??= showSelecting(ui, ui.getEditorText(), handleKey);
    }
    if (mode === "target") {
      closeTarget ??= showTarget(ui, handleKey, (text) => void send(text));
    }
    tui?.requestRender();
  };
  const leave = (member: Member) => {
    const opened = runtime.panel.mode === "target";
    apply({ type: "idle", name: member.name }, rows);
    if (!opened || runtime.panel.mode === "target") return;
    ui.notify(`${formatLabel(member.agent, member.name)}: ${describeOutcome(member)}`, "info");
  };

  const unsubscribe = pool.subscribe((event) => {
    if (event.type === "idle") leave(event.member);
    rows = pool.list();
    refresh();
  });
  return {
    toggle: () => apply({ type: "toggle" }, pool.list()),
    detach() {
      attached = false;
      unsubscribe();
      closeTarget?.();
      closeSelecting?.();
      runtime.panel = { mode: "normal" };
      hide();
    },
  };
}

function onSignal(listener: () => void): () => void {
  for (const signal of SIGNALS) process.on(signal, listener);
  return () => {
    for (const signal of SIGNALS) process.off(signal, listener);
  };
}

function ask(pi: ExtensionAPI, event: string): boolean {
  let answer = false;
  pi.events.emit(event, (value: boolean) => {
    answer = value;
  });
  return answer;
}

export function hasActive(pi: ExtensionAPI): boolean {
  return ask(pi, ACTIVE_EVENT);
}

export function takeActivity(pi: ExtensionAPI): boolean {
  return ask(pi, ACTIVITY_EVENT);
}

async function closeSession(session: Session): Promise<void> {
  const { delivery, pool, prompts } = session.runtime;
  delivery.dispose();
  session.detach();
  await pool.dispose();
  prompts.dispose();
}

export function register(pi: ExtensionAPI) {
  let session: Session | undefined;

  const [subagents, steer] = createTools(pi, () => {
    if (!session) throw new Error("Subagents are unavailable");
    return session.runtime;
  });
  pi.registerTool(subagents);
  pi.registerTool(steer);
  pi.registerMessageRenderer(GROUP_TYPE, renderGroup);
  pi.registerMessageRenderer(STEER_TYPE, renderSteer);
  pi.registerShortcut(SELECT_KEY, {
    description: "Select a subagent to steer",
    handler: () => session?.toggle(),
  });
  pi.events.on(ACTIVE_EVENT, (reply) => {
    if (typeof reply === "function") reply((session?.runtime.pool.list().length ?? 0) > 0);
  });
  pi.events.on(ACTIVITY_EVENT, (reply) => {
    if (typeof reply === "function") reply(session?.runtime.pool.takeActivity() ?? false);
  });

  pi.on("session_start", async (_event, ctx) => {
    if (session) await closeSession(session);

    const cwd = ctx.cwd;
    const prompts = createPromptQueue(pi, ctx.ui);
    const pool = createPool({
      store: createStore(cwd),
      prompts,
      open: openSubsession,
      profiles: async () => {
        const profiles = await loadAgentProfiles(cwd);
        return new Set(profiles.flatMap((profile) => (profile.agent ? [profile.name] : [])));
      },
    });
    const held = ctx.mode === "print" || ctx.mode === "json";
    const delivery = held ? createHeldDelivery(pi, pool, onSignal) : createLiveDelivery(pi);
    pool.subscribe((event) => {
      if (event.type === "group") delivery.deliver(event.members);
    });

    const runtime: Runtime = { prompts, pool, delivery, panel: { mode: "normal" } };
    const view = ctx.mode === "tui" ? showPanel(pi, ctx, runtime) : { toggle() {}, detach() {} };
    session = { runtime, ...view };
  });

  pi.on("agent_settled", (event) => {
    if (event.aborted) session?.runtime.pool.stopAll("interrupt");
  });

  pi.on("session_shutdown", async () => {
    const current = session;
    session = undefined;
    if (current) await closeSession(current);
  });
}

export default function (pi: ExtensionAPI) {
  register(pi);
}
