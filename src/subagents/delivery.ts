import type { CustomMessageEntryDraft, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatLabel } from "./format.js";
import type { Delivery, Member, Pool } from "./types.js";

export const GROUP_TYPE = "subagents";

export function describeOutcome(member: Pick<Member, "outcome" | "stopCause">): string {
  const user = member.stopCause === "user" || member.stopCause === "interrupt";
  return member.outcome === "aborted" && user ? "aborted by user" : member.outcome;
}

export function groupMessage(members: Member[]): {
  content: string;
  details: Omit<Member, "output" | "steers">[];
} {
  const sections = members.map((member) => {
    const label = formatLabel(member.agent, member.name);
    const steers = (member.steers ?? []).map((text) => `- ${text.trim().replaceAll("\n", "\n  ")}`);
    return [
      `<subagent name="${label}" outcome="${describeOutcome(member)}">`,
      ...(steers.length > 0 ? ["User steered:", ...steers, ""] : []),
      member.output.trim() || "No output",
      "</subagent>",
    ].join("\n");
  });
  return {
    content: [`Subagents finished (${members.length})`, ...sections].join("\n\n"),
    details: members.map(({ output, steers, ...rest }) => rest),
  };
}

export function createLiveDelivery(pi: ExtensionAPI): Delivery {
  let active = true;
  return {
    deliver(members) {
      if (!active) return;
      const { content, details } = groupMessage(members);
      const interrupted = members.some((member) => member.stopCause === "interrupt");
      pi.sendMessage(
        { customType: GROUP_TYPE, content, display: true, details },
        interrupted ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
      );
    },
    dispose() {
      active = false;
    },
  };
}

function draftGroup(members: Member[]): CustomMessageEntryDraft {
  const { content, details } = groupMessage(members);
  return { type: "custom_message", customType: GROUP_TYPE, content, display: true, details };
}

export function createHeldDelivery(
  pi: ExtensionAPI,
  pool: Pool,
  onSignal: (listener: () => void) => () => void,
): Delivery {
  const live = createLiveDelivery(pi);
  let active = true;
  let held: Member[][] | undefined;
  let release: (() => void) | undefined;

  const detach = pi.on("agent_before_settle", async (event) => {
    if (!active || pool.list().length === 0) return undefined;

    const groups: Member[][] = [];
    const waiting = Promise.withResolvers<boolean>();
    held = groups;
    release = () => waiting.resolve(false);
    const unlisten = onSignal(() => waiting.resolve(true));
    const signaled = await waiting.promise;
    unlisten();
    held = undefined;
    release = undefined;
    if (!active) return undefined;

    if (signaled) pool.stopAll("interrupt");
    if (groups.length === 0) return undefined;
    const entries = [...event.entries, ...groups.map(draftGroup)];
    return signaled ? { entries } : { entries, continue: true };
  });

  return {
    deliver(members) {
      if (!held) return live.deliver(members);
      held.push(members);
      if (pool.list().length === 0) release?.();
    },
    dispose() {
      active = false;
      detach();
      live.dispose();
      release?.();
    },
  };
}
