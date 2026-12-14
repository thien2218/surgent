import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAgentProfiles } from "../agent/storage.js";
import { createPromptQueue } from "../prompt.js";
import { createLiveDelivery, GROUP_TYPE } from "./delivery.js";
import { createPool } from "./pool.js";
import { createStore } from "./store.js";
import { openSubsession } from "./subsession.js";
import { createTools, renderGroup } from "./tools.js";
import type { Runtime } from "./types.js";

async function closeRuntime(runtime: Runtime): Promise<void> {
  runtime.delivery.dispose();
  await runtime.pool.dispose();
  runtime.prompts.dispose();
}

export function register(pi: ExtensionAPI) {
  let runtime: Runtime | undefined;

  const [subagents, steer] = createTools(pi, () => {
    if (!runtime) throw new Error("Subagents are unavailable");
    return runtime;
  });
  pi.registerTool(subagents);
  pi.registerTool(steer);
  pi.registerMessageRenderer(GROUP_TYPE, renderGroup);

  pi.on("session_start", async (_event, ctx) => {
    if (runtime) await closeRuntime(runtime);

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
    runtime = { prompts, pool, delivery };
  });

  pi.on("session_shutdown", async () => {
    const current = runtime;
    runtime = undefined;
    if (current) await closeRuntime(current);
  });
}

export default function (pi: ExtensionAPI) {}
