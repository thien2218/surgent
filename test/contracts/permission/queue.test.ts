import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import permissionExtension from "../../../src/permission/index.js";
import { createPromptQueue } from "../../../src/prompt.js";
import { makePermissionContext, makePermissionSession } from "../../helpers/permission.js";
import { capturePrompts } from "../../helpers/prompt.js";
import { createWorkspace, type Workspace } from "../../helpers/workspace.js";

let workspace: Workspace;

beforeEach(async () => {
  workspace = await createWorkspace({ prefix: "surgent-permission-queue-", changeCwd: true });
});

function setup() {
  const pi = makePermissionSession({ description: "test" }, "restricted");
  const ctx = makePermissionContext(workspace.cwd, true);
  permissionExtension(pi.api);
  const shown = capturePrompts(ctx.ui.custom);
  const call = (path: string) =>
    pi.event("tool_call")(
      { type: "tool_call", toolCallId: path, toolName: "write", input: { path, content: "text" } } as ToolCallEvent,
      ctx,
    );
  return { pi, ctx, shown, call };
}

describe("concurrent permission prompts", () => {
  it("shows them one after the other in the order they were raised when there is a prompt queue", async () => {
    const { pi, ctx, shown, call } = setup();
    const queue = createPromptQueue(pi.api, ctx.ui);
    onTestFinished(() => queue.dispose());
    const show = vi.spyOn(queue, "show");

    const first = call("first.txt");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const second = call("second.txt");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));

    expect(shown).toHaveLength(1);
    expect(shown[0]!.text()).toContain("first.txt");
    shown[0]!.done({ allowed: true });
    expect(await first).toBeUndefined();

    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.text()).toContain("second.txt");
    shown[1]!.done({ allowed: false });
    expect(await second).toMatchObject({ block: true, reason: expect.stringContaining("User rejected") });
  });

  it("treats a prompt that the queue cancelled as a cancelled request", async () => {
    const { pi, ctx, shown, call } = setup();
    const queue = createPromptQueue(pi.api, ctx.ui);

    const pending = call("first.txt");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    queue.dispose();

    expect(await pending).toEqual({ block: true, reason: "Permission request was cancelled" });
  });

  it("shows them at the same time when there is no prompt queue", async () => {
    const { shown, call } = setup();

    const first = call("first.txt");
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    const second = call("second.txt");
    await vi.waitFor(() => expect(shown).toHaveLength(2));

    expect(shown.map((prompt) => prompt.closed)).toEqual([false, false]);
    shown[1]!.done({ allowed: false });
    shown[0]!.done({ allowed: true });
    expect(await first).toBeUndefined();
    expect(await second).toMatchObject({ block: true, reason: expect.stringContaining("User rejected") });
  });
});
