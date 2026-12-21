import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadAgents } from "../../../src/agent/storage.js";
import { createSession } from "../../../src/subagents/sdk.js";
import { assistantMessage } from "../../helpers/commands.js";
import { fauxSessions, subagentsSetup } from "../../helpers/subagents.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn() };
});
afterEach(() => { vi.mocked(createAgentSession).mockReset(); });

async function setup() {
  const fixture = await subagentsSetup();
  const created = await fauxSessions(fixture.runtime);
  const [agent] = await loadAgents(fixture.cwd, "worker");
  const open = async () => {
    const session = await createSession(fixture.request, agent, fixture.store);
    onTestFinished(() => session.dispose());
    return session;
  };
  return { ...fixture, created, agent, open };
}

async function userExtension(directory: string, name: string) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${name}.ts`);
  await writeFile(file, `export default (pi) => pi.registerTool({ name: "${name}", label: "${name}", description: "User tool", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: null }) });\n`);
  return file;
}

function launchWith(args: string[]) {
  const argv = process.argv;
  process.argv = [...argv.slice(0, 2), ...args];
  onTestFinished(() => { process.argv = argv; });
}

describe("subsession SDK session", () => {
  it("gives a new subsession the main session's model and thinking level", async () => {
    const { request, ctx, open } = await setup();
    request.ctx = { ...ctx, thinkingLevel: "low" };
    const session = await open();
    expect(session.model?.id).toBe("faux-model");
    expect(session.thinkingLevel).toBe("low");
  });

  it("applies the profile's model, thinking level, system prompt, and tools", async () => {
    const { agent, faux, open } = await setup();
    agent.meta.model = `${faux.getModel().provider}/faux-other`;
    agent.meta.thinking_level = "high";
    const session = await open();
    expect(session.model?.id).toBe("faux-other");
    expect(session.thinkingLevel).toBe("high");
    expect(session.systemPrompt).toContain("Worker instructions");
    expect(session.getActiveToolNames()).toEqual(["read"]);
  });

  it("activates every tool of the subsession's extensions when the profile lists none", async () => {
    const { agent, open } = await setup();
    delete agent.meta.tools;
    const session = await open();
    const active = session.getActiveToolNames();
    expect(active).toEqual(expect.arrayContaining(["read", "bash", "patch", "code_map", "questionnaire", "web_search"]));
    expect(active).not.toContain("edit");
    for (const name of ["subagent", "subagents", "steer"]) expect(active).not.toContain(name);
  });

  it("gives a subsession the tools of the user's project and global extensions", async () => {
    const { agent, cwd, global, open } = await setup();
    await userExtension(join(cwd, ".pi", "extensions"), "project_tool");
    await userExtension(join(global, "..", "extensions"), "global_tool");
    delete agent.meta.tools;
    expect((await open()).getActiveToolNames()).toEqual(expect.arrayContaining(["project_tool", "global_tool", "web_search"]));
  });

  it("leaves project extensions out when the project is not trusted", async () => {
    const { request, ctx, agent, cwd, global, open } = await setup();
    await userExtension(join(cwd, ".pi", "extensions"), "project_tool");
    await userExtension(join(global, "..", "extensions"), "global_tool");
    request.ctx = { ...ctx, isProjectTrusted: () => false };
    delete agent.meta.tools;
    const active = (await open()).getActiveToolNames();
    expect(active).toContain("global_tool");
    expect(active).not.toContain("project_tool");
  });

  it("follows the extension flags surgent was launched with", async () => {
    const { agent, cwd, open } = await setup();
    await userExtension(join(cwd, ".pi", "extensions"), "project_tool");
    launchWith(["--no-extensions", "-e", await userExtension(join(cwd, "launch"), "launch_tool")]);
    delete agent.meta.tools;
    const active = (await open()).getActiveToolNames();
    expect(active).toEqual(expect.arrayContaining(["launch_tool", "web_search"]));
    expect(active).not.toContain("project_tool");
  });

  it("keeps surgent's own tool when a user extension registers the same name", async () => {
    const { cwd, open } = await setup();
    await userExtension(join(cwd, ".pi", "extensions"), "web_search");
    const tool = (await open()).getAllTools().find((candidate) => candidate.name === "web_search");
    expect(tool?.description).not.toBe("User tool");
  });

  it("activates no tool for an empty tool list", async () => {
    const { agent, open } = await setup();
    agent.meta.tools = [];
    expect((await open()).getActiveToolNames()).toEqual([]);
  });

  it("rejects an unknown profile model before creating a session", async () => {
    const { agent, open } = await setup();
    agent.meta.model = "missing/model";
    await expect(open()).rejects.toThrow('Unknown model "missing/model"');
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("stores a new session under the subsessions directory, linked to the main session", async () => {
    const { request, ctx, cwd, open } = await setup();
    const parent = join(cwd, "parent.jsonl");
    request.ctx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionFile: () => parent } };
    const session = await open();
    expect(session.sessionManager.getSessionDir()).toBe(join(cwd, ".pi", "subsessions"));
    expect(session.sessionManager.getHeader()?.parentSession).toBe(parent);
  });

  it("reopens a session by id and keeps its thinking level", async () => {
    const { request, ctx, faux, open } = await setup();
    request.ctx = { ...ctx, thinkingLevel: "low" };
    const first = await open();
    faux.setResponses([fauxAssistantMessage("saved answer")]);
    await first.prompt("Task");
    first.dispose();

    request.id = first.sessionId;
    request.ctx = { ...ctx, thinkingLevel: "high" };
    const second = await open();

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.sessionManager.getSessionFile()).toBe(first.sessionManager.getSessionFile());
    expect(second.thinkingLevel).toBe("low");
    expect(second.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "saved answer" }] });
  });

  it("applies the profile's thinking level to a reopened session", async () => {
    const { request, agent, cwd, open } = await setup();
    const manager = SessionManager.create(cwd, join(cwd, ".pi", "subsessions"));
    manager.appendMessage(assistantMessage("saved"));
    request.id = manager.getSessionId();
    agent.meta.thinking_level = "high";
    expect((await open()).thinkingLevel).toBe("high");
  });

  it("rejects an id without a session file before creating a session", async () => {
    const { request, open } = await setup();
    request.id = "missing";
    await expect(open()).rejects.toThrow("Subsession file not found: missing");
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("binds the session's extensions to the main UI only when there is one", async () => {
    const { request, ctx, ui, created, open } = await setup();
    created.prepare = (session) => { vi.spyOn(session, "bindExtensions"); };
    await open();
    request.ctx = { ...ctx, hasUI: true };
    await open();
    expect(created.sessions[0]!.bindExtensions).toHaveBeenCalledWith({ mode: "print", uiContext: undefined });
    expect(created.sessions[1]!.bindExtensions).toHaveBeenCalledWith({ mode: "print", uiContext: ui });
  });

  it("disposes the session when binding its extensions fails", async () => {
    const { created, open } = await setup();
    created.prepare = (session) => {
      vi.spyOn(session, "bindExtensions").mockRejectedValue(new Error("bind failed"));
      vi.spyOn(session, "dispose");
    };
    await expect(open()).rejects.toThrow("bind failed");
    expect(created.sessions[0]!.dispose).toHaveBeenCalledOnce();
  });
});
