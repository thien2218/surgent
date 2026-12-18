import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capturePrompts } from "../../helpers/prompt.js";
import { holdResponse, registerSetup, routeResponses, userTexts } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

const TURN = { triggerTurn: true, deliverAs: "steer" };

describe("background subagents", () => {
  it("returns at once and delivers one combined message when every subagent of the call is idle", async () => {
    const { call, faux, sendMessage } = await registerSetup();
    const gate = Promise.withResolvers<void>();
    routeResponses(faux, {
      "Survey the auth module": [async () => {
        await gate.promise;
        return fauxAssistantMessage("Auth survey");
      }],
      "Fix the login redirect": [fauxAssistantMessage("Redirect fixed")],
    });

    expect(await call("subagents", { tasks: [
      { name: "auth_module_survey", agent: "worker", task: "Survey the auth module" },
      { name: "fix_login_redirect", agent: "worker", task: "Fix the login redirect" },
    ] })).toBe("Started 2 subagents.");
    await vi.waitFor(async () => {
      expect(await call("subagents", { list: true })).toBe("worker::auth_module_survey running\nworker::fix_login_redirect idle");
    });
    expect(sendMessage).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    const [message, options] = sendMessage.mock.calls[0]!;
    expect(options).toEqual(TURN);
    expect(message).toMatchObject({
      customType: "subagents", display: true,
      content: [
        "Subagents finished (2)",
        '<subagent name="worker::auth_module_survey" outcome="done">\nAuth survey\n</subagent>',
        '<subagent name="worker::fix_login_redirect" outcome="done">\nRedirect fixed\n</subagent>',
      ].join("\n\n"),
      details: [
        { name: "auth_module_survey", agent: "worker", outcome: "done", usage: { cost: 0 } },
        { name: "fix_login_redirect", agent: "worker", outcome: "done" },
      ],
    });
    expect(await call("subagents", { list: true })).toBe("worker::auth_module_survey idle\nworker::fix_login_redirect idle");
  });

  it("resumes an idle subagent by name with its earlier conversation", async () => {
    const { call, faux, sendMessage, delivered } = await registerSetup();
    let seen: string[] = [];
    routeResponses(faux, { "First task": [fauxAssistantMessage("First answer"), (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("Second answer");
    }] });

    await call("subagents", { tasks: [{ name: "first_task", agent: "worker", task: "First task" }] });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(await call("subagents", { tasks: [{ name: "first_task", task: "Continue the work" }] })).toBe("Started 1 subagent.");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));

    expect(seen).toEqual(["First task", "Continue the work"]);
    expect(delivered()).toEqual([
      'Subagents finished (1)\n\n<subagent name="worker::first_task" outcome="done">\nFirst answer\n</subagent>',
      'Subagents finished (1)\n\n<subagent name="worker::first_task" outcome="done">\nSecond answer\n</subagent>',
    ]);
    expect(createAgentSession).toHaveBeenCalledTimes(2);
  });

  it("delivers a steering message to a running subagent before its next model call", async () => {
    const { call, faux, sendMessage, delivered } = await registerSetup();
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    let seen: string[] = [];
    routeResponses(faux, { "First task": [async () => {
      reached.resolve();
      await gate.promise;
      return fauxAssistantMessage("First answer");
    }, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("Final answer");
    }] });

    await call("subagents", { tasks: [{ name: "first_task", agent: "worker", task: "First task" }] });
    await reached.promise;
    expect(await call("steer", { name: "first_task", message: "Also check the middleware" })).toBe("Steered first_task.");
    gate.resolve();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    expect(seen).toEqual(["First task", "Also check the middleware"]);
    expect(delivered()).toEqual(['Subagents finished (1)\n\n<subagent name="worker::first_task" outcome="done">\nFinal answer\n</subagent>']);
  });

  it("stops one subagent and still waits for the rest of its group", async () => {
    const { call, faux, sendMessage, delivered } = await registerSetup();
    const first = holdResponse();
    const second = holdResponse();
    routeResponses(faux, { "First task": [first.response], "Second task": [second.response] });
    await call("subagents", { tasks: [
      { name: "first_task", agent: "worker", task: "First task" },
      { name: "second_task", agent: "worker", task: "Second task" },
    ] });
    await Promise.all([first.started, second.started]);

    expect(await call("steer", { name: "first_task", stop: true })).toBe("Stopped first_task.");
    await vi.waitFor(async () => {
      expect(await call("subagents", { list: true })).toBe("worker::first_task idle\nworker::second_task running");
    });
    expect(sendMessage).not.toHaveBeenCalled();
    await call("steer", { name: "second_task", stop: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    expect(delivered()).toEqual([[
      "Subagents finished (2)",
      '<subagent name="worker::first_task" outcome="aborted">\nNo output\n</subagent>',
      '<subagent name="worker::second_task" outcome="aborted">\nNo output\n</subagent>',
    ].join("\n\n")]);
    expect(sendMessage.mock.calls[0]![0].details).toMatchObject([{ stopCause: "agent" }, { stopCause: "agent" }]);
  });

  it("interrupts a subagent and continues it with the message in the same group", async () => {
    const { call, faux, sendMessage, delivered } = await registerSetup();
    const held = holdResponse();
    let seen: string[] = [];
    routeResponses(faux, { "First task": [held.response, (context) => {
      seen = userTexts(context);
      return fauxAssistantMessage("Auth tests pass");
    }] });
    await call("subagents", { tasks: [{ name: "first_task", agent: "worker", task: "First task" }] });
    await held.started;

    expect(await call("steer", { name: "first_task", stop: true, message: "Run only the auth tests" })).toBe("Interrupted first_task.");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());

    expect(seen).toEqual(["First task", "Run only the auth tests"]);
    expect(delivered()).toEqual(['Subagents finished (1)\n\n<subagent name="worker::first_task" outcome="done">\nAuth tests pass\n</subagent>']);
    expect(createAgentSession).toHaveBeenCalledOnce();
  });

  it("starts nothing and leaves no record when a call is rejected", async () => {
    const { call, cwd, sendMessage } = await registerSetup();
    await expect(call("subagents", { tasks: [
      { name: "first_task", agent: "worker", task: "First task" },
      { name: "second_task", agent: "missing", task: "Second task" },
    ] })).rejects.toThrow(/^tasks\[1\]\.agent: unknown agent$/);
    expect(createAgentSession).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    await expect(readFile(join(cwd, ".pi", "subsessions.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shows a subagent's prompt through the main session's queue and lists it as waiting until it is answered", async () => {
    const { call, faux, sendMessage, delivered, ui, local, cwd } = await registerSetup({ mode: "restricted", hasUI: true });
    await writeFile(join(local, "worker.md"), "---\ndescription: Test worker\ntools: [read, write]\n---\nWorker instructions\n");
    const shown = capturePrompts(ui.custom);
    const target = join(cwd, "note.txt");
    routeResponses(faux, { "Write the note": [
      fauxAssistantMessage(fauxToolCall("write", { path: target, content: "text" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Wrote the note"),
    ] });

    await call("subagents", { tasks: [{ name: "write_note", agent: "worker", task: "Write the note" }] });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]!.text().split("\n")[0]).toBe(" worker::write_note");
    expect(await call("subagents", { list: true })).toBe("worker::write_note waiting");

    shown[0]!.done({ allowed: true });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(delivered()).toEqual(['Subagents finished (1)\n\n<subagent name="worker::write_note" outcome="done">\nWrote the note\n</subagent>']);
    expect(await readFile(target, "utf8")).toBe("text");
  });
});
