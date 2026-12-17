import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatLabel } from "./format.js";
import type { Delivery, Member } from "./types.js";

export const GROUP_TYPE = "subagents";

export function describeOutcome(member: Pick<Member, "outcome" | "stopCause">): string {
  const user = member.stopCause === "user" || member.stopCause === "interrupt";
  return member.outcome === "aborted" && user ? "aborted by user" : member.outcome;
}

export function groupMessage(members: Member[]): {
  content: string;
  details: Omit<Member, "output">[];
} {
  const sections = members.map((member) => {
    const heading = `## ${formatLabel(member.agent, member.name)}: ${describeOutcome(member)}`;
    return `${heading}\n${member.output.trim() || "No output"}`;
  });
  return {
    content: [`Subagents finished (${members.length})`, ...sections].join("\n\n"),
    details: members.map(({ output, ...rest }) => rest),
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
