import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPlanLoop } from "../../../src/commands/helpers.js";
import { createStore } from "../../../src/subagents/store.js";
import { assistantMessage, commandContext, commandWorkspace, PLAN_ID, planMetadata, storePlans } from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";
import { fakeSubsession } from "../../helpers/pool.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink), writeFile: vi.fn(actual.writeFile) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(unlink).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(spawn).mockReset();
});

async function setup() {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(unlink).mockImplementation(actual.unlink);
  vi.mocked(writeFile).mockImplementation(actual.writeFile);
  const cwd = await commandWorkspace();
  const context = commandContext(cwd);
  const extension = recordExtension();
  const session = fakeSubsession(PLAN_ID);
  const store = createStore(cwd);
  await storePlans(cwd, { [PLAN_ID]: planMetadata() });
  const outputPath = join(cwd, ".pi", "plans", `${PLAN_ID}.md`);
  await rm(outputPath, { force: true });
  const run = (output = "  Initial plan  \n\n", subsession = session) =>
    runPlanLoop(extension.api, context.ctx, store, subsession, output);
  const action = (kind: "save" | "forward" | "open", hasPath = true) => {
    context.interact((component) => {
      component.handleInput?.("\t");
      const offset = kind === "forward" ? 0 : kind === "open" ? 1 : hasPath ? 2 : 1;
      for (let index = 0; index < offset; index++) component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });
  };
  return { cwd, ...context, extension, session, outputPath, run, action, actual };
}

describe("plan review persistence", () => {
  it("saves normalized output and retains its resumable session", async () => {
    const { cwd, session, outputPath, run, action, ui } = await setup();
    action("save");

    await run();

    expect(await readFile(outputPath, "utf8")).toBe("  Initial plan\n");
    expect(JSON.parse(await readFile(join(cwd, ".pi", "subsessions.json"), "utf8"))).toHaveProperty(PLAN_ID);
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(`/plan ${PLAN_ID}`), "info");
    expect(session.run).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it("runs feedback in the run view, then saves and presents the revised output", async () => {
    const { session, outputPath, run, interact, ui } = await setup();
    interact((component) => {
      component.handleInput?.("\t");
      for (let index = 0; index < 3; index++) component.handleInput?.("\x1b[B");
      component.handleInput?.("Include rollback");
      component.handleInput?.("\r");
    });
    interact(() => {
      expect(ui.setWidget).toHaveBeenLastCalledWith("planner", expect.any(Function));
      session.runs[0]!.finish({ output: "Revised plan" });
    });
    interact((component) => {
      expect(component.render(100).join("\n")).toContain("Revised plan");
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });

    await run();

    expect(session.run).toHaveBeenCalledExactlyOnceWith("Include rollback");
    expect(ui.setWidget).toHaveBeenLastCalledWith("planner", undefined);
    expect(await readFile(outputPath, "utf8")).toBe("Revised plan\n");
  });

  it("reports write failure without claiming success, and permits saving after recovery", async () => {
    const { cwd, outputPath, ui, run, action, interact } = await setup();
    await rm(join(cwd, ".pi", "plans"), { recursive: true });
    action("save", false);
    interact(async (component) => {
      expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Failed to save plan:"), "error");
      expect(ui.notify).not.toHaveBeenCalledWith(expect.anything(), "info");
      expect(component.render(100).join("\n")).not.toContain("Open plan in external editor");
      await mkdir(join(cwd, ".pi", "plans"));
      component.handleInput?.("\t");
      component.handleInput?.("\x1b[B");
      component.handleInput?.("\r");
    });
    action("save");

    await run();

    expect(await readFile(outputPath, "utf8")).toBe("  Initial plan\n");
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining(outputPath), "info");
    expect(ui.notify.mock.calls.some(([message]) => message.includes("Saved plan to null"))).toBe(false);
  });

  it("rejects when the review cannot be shown", async () => {
    const { ui, run } = await setup();
    ui.custom.mockRejectedValueOnce(new Error("review failed"));

    await expect(run()).rejects.toThrow("review failed");
  });
});

describe("plan actions", () => {
  it.each(["discard", "forward"] as const)("removes plan artifacts in the background after %s", async (kind) => {
    const { cwd, run, interact, action, extension, actual } = await setup();
    const manager = SessionManager.create(cwd, join(cwd, ".pi", "subsessions"));
    manager.appendMessage(assistantMessage("Stored plan"));
    const session = fakeSubsession(manager.getSessionId());
    const transcript = manager.getSessionFile()!;
    const planPath = join(cwd, ".pi", "plans", `${session.id}.md`);
    await storePlans(cwd, { [session.id]: planMetadata() });
    const deleted = Promise.withResolvers<void>();
    vi.mocked(unlink).mockImplementation(async (path) => {
      await actual.unlink(path);
      if (path === transcript) deleted.resolve();
    });
    if (kind === "forward") action("forward");
    else interact((component) => component.handleInput?.("\x1b"));

    await run(undefined, session);
    await deleted.promise;

    await expect(readFile(planPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(transcript)).rejects.toMatchObject({ code: "ENOENT" });
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(cwd, ".pi", "subsessions.json"), "utf8"))).toEqual({});
    });
    if (kind === "forward") {
      expect(extension.api.sendUserMessage).toHaveBeenCalledExactlyOnceWith("Initial plan");
    } else {
      expect(extension.api.sendUserMessage).not.toHaveBeenCalled();
    }
  });

  it.each(["empty", "dispatch"])("retains the plan when forwarding fails due to %s", async (failure) => {
    const { cwd, ui, outputPath, extension, run, action } = await setup();
    const output = failure === "empty" ? " \n " : "  Initial plan  \n\n";
    if (failure === "dispatch") vi.mocked(extension.api.sendUserMessage).mockImplementationOnce(() => { throw new Error("dispatch failed"); });
    action("forward");
    action("save");

    await run(output);

    expect(ui.notify).toHaveBeenCalledWith(
      failure === "empty" ? "No plan to forward" : "Failed to forward plan",
      failure === "empty" ? "warning" : "error",
    );
    expect(await readFile(outputPath, "utf8")).toBe(`${output.trimEnd()}\n`);
    expect(JSON.parse(await readFile(join(cwd, ".pi", "subsessions.json"), "utf8"))).toHaveProperty(PLAN_ID);
    expect(unlink).not.toHaveBeenCalledWith(outputPath);
    if (failure === "empty") expect(extension.api.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([0, 1])("opens the saved file and returns to review after editor exit %i", async (exitCode) => {
    const { cwd, outputPath, ui, run, action } = await setup();
    const settings = SettingsManager.inMemory({ externalEditor: "fake-editor --wait" });
    vi.spyOn(SettingsManager, "create").mockReturnValue(settings);
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", exitCode));
      return child as ReturnType<typeof spawn>;
    });
    action("open");
    action("save");

    await run();

    expect(spawn).toHaveBeenCalledWith("fake-editor", ["--wait", outputPath], expect.objectContaining({ stdio: "inherit" }));
    expect(SettingsManager.create).toHaveBeenCalledWith(cwd, undefined, { projectTrusted: true });
    expect(ui.custom).toHaveBeenCalledTimes(2);
    if (exitCode !== 0) expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Failed to open"), "error");
  });

  it.each(["ENOENT", "EACCES"])("continues session removal after Markdown deletion error %s", async (code) => {
    const { cwd, ui, run, interact, actual } = await setup();
    const removed = Promise.withResolvers<void>();
    const error = Object.assign(new Error("cannot unlink"), { code });
    const manager = SessionManager.create(cwd, join(cwd, ".pi", "subsessions"));
    manager.appendMessage(assistantMessage("Stored plan"));
    const session = fakeSubsession(manager.getSessionId());
    await storePlans(cwd, { [session.id]: planMetadata() });
    const transcript = manager.getSessionFile()!;
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (String(path).endsWith(".md")) {
        if (code === "ENOENT") await actual.unlink(path);
        throw error;
      }
      await actual.unlink(path);
      if (path === transcript) removed.resolve();
    });
    interact((component) => component.handleInput?.("\x1b"));

    await run(undefined, session);
    await removed.promise;

    if (code === "EACCES") {
      expect(ui.notify).toHaveBeenCalledWith(
        `Failed to delete plan file ${join(cwd, ".pi", "plans", `${session.id}.md`)}`,
        "error",
      );
    } else {
      expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Failed to delete"), "error");
    }
  });
});
