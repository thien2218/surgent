import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createLiveDelivery, groupMessage } from "../../../src/subagents/delivery.js";
import type { Member } from "../../../src/subagents/types.js";

function member(overrides: Partial<Member>): Member {
  return {
    name: "auth_module_survey", agent: "scout", outcome: "done", output: "Final answer",
    usage: { input: 10, output: 5, cost: 0.25 }, ...overrides,
  };
}

describe("group message", () => {
  it("lists every subagent under its label and outcome with its final message", () => {
    const members = [
      member({}),
      member({ name: "fix_login_redirect", agent: "general", outcome: "aborted", stopCause: "user", output: "" }),
    ];
    expect(groupMessage(members).content).toBe([
      "Subagents finished (2)",
      "## scout::auth_module_survey: done\nFinal answer",
      "## general::fix_login_redirect: aborted by user\nNo output",
    ].join("\n\n"));
  });

  it.each([
    [{ outcome: "done" }, "done"],
    [{ outcome: "error" }, "error"],
    [{ outcome: "aborted" }, "aborted"],
    [{ outcome: "aborted", stopCause: "agent" }, "aborted"],
    [{ outcome: "aborted", stopCause: "user" }, "aborted by user"],
    [{ outcome: "aborted", stopCause: "interrupt" }, "aborted by user"],
    [{ outcome: "done", stopCause: "user" }, "done"],
  ] as const)("reports %j as %s", (overrides, text) => {
    expect(groupMessage([member(overrides)]).content).toContain(`## scout::auth_module_survey: ${text}\n`);
  });

  it("trims the output and replaces blank output", () => {
    expect(groupMessage([member({ output: "\n  Answer \n" })]).content).toMatch(/: done\nAnswer$/);
    expect(groupMessage([member({ output: " \n" })]).content).toMatch(/: done\nNo output$/);
  });

  it("holds each subagent's name, agent, outcome, and usage in the details, without the output", () => {
    const members = [member({}), member({ name: "second", outcome: "aborted", stopCause: "agent" })];
    expect(groupMessage(members).details).toEqual([
      { name: "auth_module_survey", agent: "scout", outcome: "done", usage: { input: 10, output: 5, cost: 0.25 } },
      { name: "second", agent: "scout", outcome: "aborted", stopCause: "agent", usage: { input: 10, output: 5, cost: 0.25 } },
    ]);
  });
});

describe("live delivery", () => {
  function setup() {
    const sendMessage = vi.fn();
    return { sendMessage, delivery: createLiveDelivery({ sendMessage } as unknown as ExtensionAPI) };
  }

  it.each([
    [[member({})]],
    [[member({ outcome: "error" }), member({ outcome: "aborted", stopCause: "user" })]],
    [[member({ outcome: "aborted", stopCause: "agent" })]],
    [[member({ outcome: "done", stopCause: "user" })]],
  ])("sends group %# as a steer that starts a turn", (members) => {
    const { delivery, sendMessage } = setup();
    delivery.deliver(members);
    const { content, details } = groupMessage(members);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      { customType: "subagents", content, display: true, details },
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  it("sends a group with a member stopped by an interrupt without starting a turn", () => {
    const { delivery, sendMessage } = setup();
    const members = [member({}), member({ name: "second", outcome: "aborted", stopCause: "interrupt" })];
    delivery.deliver(members);
    const { content, details } = groupMessage(members);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      { customType: "subagents", content, display: true, details },
      { triggerTurn: false },
    );
  });

  it("sends nothing after it is disposed", () => {
    const { delivery, sendMessage } = setup();
    delivery.dispose();
    delivery.deliver([member({})]);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
