import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createStore } from "../../../src/subagents/store.js";
import type { StoreRecord } from "../../../src/subagents/types.js";
import { agentWorkspace } from "../../helpers/agent.js";
import { assistantMessage } from "../../helpers/commands.js";

function record(overrides: Partial<StoreRecord> = {}): StoreRecord {
  return {
    agent: "worker", pid: "parent", by: "agent", name: "first_task",
    usage: { input: 1, output: 2, cost: 0.5 }, ...overrides,
  };
}

async function setup() {
  const workspace = await agentWorkspace();
  const directory = join(workspace.cwd, ".pi", "subsessions");
  await mkdir(directory);
  const path = join(workspace.cwd, ".pi", "subsessions.json");
  return { ...workspace, directory, path, store: createStore(workspace.cwd) };
}

function transcript(cwd: string, directory: string) {
  const manager = SessionManager.create(cwd, directory);
  manager.appendMessage(assistantMessage("saved"));
  return manager;
}

describe("subsession records", () => {
  it("finds a saved record by session id", async () => {
    const { store } = await setup();
    expect(await store.find("child")).toBeUndefined();
    await store.save("child", record());
    expect(await store.find("child")).toEqual(record());
    expect(await store.find("other")).toBeUndefined();
  });

  it("replaces a record without losing other sessions", async () => {
    const { store } = await setup();
    await store.save("child", record());
    await store.save("other", record({ pid: "other-parent", name: "second_task" }));
    await store.save("child", record({ usage: { input: 12, output: 2, cost: 1 } }));
    expect(await store.find("child")).toMatchObject({ usage: { input: 12, cost: 1 } });
    expect(await store.find("other")).toMatchObject({ pid: "other-parent", name: "second_task" });
  });

  it("keeps every record of saves made at the same time", async () => {
    const { store } = await setup();
    const ids = ["one", "two", "three", "four", "five"];
    await Promise.all(ids.map((id) => store.save(id, record({ name: id }))));
    for (const id of ids) expect(await store.find(id)).toMatchObject({ name: id });
  });

  it("lists by name only the subagents of one main session that the agent started", async () => {
    const { store } = await setup();
    expect(await store.named("parent")).toEqual(new Map());
    await store.save("one", record({ name: "auth_survey", agent: "scout" }));
    await store.save("two", record({ name: "fix_redirect" }));
    await store.save("plan", record({ name: "untitled_20261214093015", by: "user", agent: "planner" }));
    await store.save("foreign", record({ name: "auth_survey", pid: "other-parent" }));
    expect(await store.named("parent")).toEqual(new Map([
      ["auth_survey", { id: "one", agent: "scout" }],
      ["fix_redirect", { id: "two", agent: "worker" }],
    ]));
    expect(await store.named("other-parent")).toEqual(new Map([["auth_survey", { id: "foreign", agent: "worker" }]]));
    expect(await store.named("unknown")).toEqual(new Map());
  });

  it("leaves records without a starter or a name in place and does not return them", async () => {
    const { store, path } = await setup();
    const legacy = {
      agent: "planner", pid: "parent", title: "Saved plan",
      usage: { input: 3, output: 4, toolCalls: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const unnamed = { ...record(), name: "" };
    await writeFile(path, JSON.stringify({ legacy, unnamed, invalid: "text" }));
    expect(await store.find("legacy")).toBeUndefined();
    expect(await store.find("unnamed")).toBeUndefined();
    expect(await store.find("invalid")).toBeUndefined();
    expect(await store.named("parent")).toEqual(new Map());

    await store.save("child", record());
    await store.remove("child");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ legacy, unnamed, invalid: "text" });
  });

  it("rejects a corrupt store without replacing it", async () => {
    const { store, path } = await setup();
    await writeFile(path, "broken JSON");
    await expect(store.find("child")).rejects.toThrow();
    await expect(store.named("parent")).rejects.toThrow();
    await expect(store.save("child", record())).rejects.toThrow();
    await expect(store.remove("child")).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("broken JSON");
  });
});

describe("subsession files", () => {
  it("finds the session file of a subsession", async () => {
    const { cwd, directory, store } = await setup();
    const manager = transcript(cwd, directory);
    transcript(cwd, directory);
    expect(await store.file(manager.getSessionId())).toEqual({ path: manager.getSessionFile(), dir: directory });
    expect(await store.file("missing")).toBeUndefined();
  });

  it("removes the record and the session file of one subsession", async () => {
    const { cwd, directory, store } = await setup();
    const removed = transcript(cwd, directory);
    const kept = transcript(cwd, directory);
    await store.save(removed.getSessionId(), record());
    await store.save(kept.getSessionId(), record({ name: "second_task" }));

    await store.remove(removed.getSessionId());

    expect(await store.find(removed.getSessionId())).toBeUndefined();
    await expect(readFile(removed.getSessionFile()!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.find(kept.getSessionId())).toMatchObject({ name: "second_task" });
    expect(await readFile(kept.getSessionFile()!, "utf8")).toContain("saved");
  });

  it("removes a record whose session file does not exist", async () => {
    const { store } = await setup();
    await store.save("child", record());
    await store.remove("child");
    expect(await store.find("child")).toBeUndefined();
    await expect(store.remove("child")).resolves.toBeUndefined();
  });
});
