import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { loadAgentProfiles } from "../agent/storage.js";
import { createPromptQueue } from "../prompt.js";
import { createLiveDelivery, GROUP_TYPE } from "./delivery.js";
import { createPool } from "./pool.js";
import { createStore } from "./store.js";
import { openSubsession } from "./subsession.js";
import { createTools, renderGroup } from "./tools.js";
import type { Pool, Runtime } from "./types.js";
import { renderList } from "./widget.js";

const WIDGET_KEY = "subagents";
const REFRESH_INTERVAL = 1000;

interface Session {
  runtime: Runtime;
  detach(): void;
}

function showWidget(ctx: ExtensionContext, pool: Pool): () => void {
  let tui: TUI | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const hide = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    tui = undefined;
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  };
  const refresh = () => {
    if (pool.list().length === 0) return hide();
    if (timer) return tui?.requestRender();

    timer = setInterval(() => tui?.requestRender(), REFRESH_INTERVAL);
    ctx.ui.setWidget(WIDGET_KEY, (owner, theme) => {
      tui = owner;
      return {
        render: (width) => renderList(pool.list(), Date.now(), width, theme),
        invalidate() {},
      };
    });
  };

  const unsubscribe = pool.subscribe(refresh);
  return () => {
    unsubscribe();
    hide();
  };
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
    const delivery = createLiveDelivery(pi);
    pool.subscribe((event) => {
      if (event.type === "group") delivery.deliver(event.members);
    });

    session = {
      runtime: { prompts, pool, delivery },
      detach: ctx.mode === "tui" ? showWidget(ctx, pool) : () => {},
    };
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

export default function (pi: ExtensionAPI) {}
