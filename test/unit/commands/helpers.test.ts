import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getPlanCompletions, parseCommandInput } from "../../../src/commands/helpers.js";
import { commandWorkspace, PLAN_ID, planMetadata, storePlans } from "../../helpers/commands.js";

describe("command input", () => {
  it.each(["", "  \t\n"])("lists plans for empty input %j", (input) => {
    expect(parseCommandInput(input)).toEqual({ kind: "list" });
  });

  it("resumes a whitespace-padded UUIDv7", () => {
    expect(parseCommandInput(` \n${PLAN_ID}\t `)).toEqual({ kind: "resume", subsessionId: PLAN_ID });
  });

  it.each(["implement caching", "01900000-0000-4000-8000-000000000001", "not-a-uuid", `${PLAN_ID} details`])(
    "treats non-resume input %j as a trimmed prompt",
    (input) => {
      expect(parseCommandInput(`  ${input}\n`)).toEqual({ kind: "prompt", prompt: input });
    },
  );
});

describe("saved plan lookup", () => {
  it("returns no plans when storage does not exist", async () => {
    const cwd = await commandWorkspace();
    expect(await getPlanCompletions(cwd, "parent-session", "")).toBeNull();
  });

  it("ignores subsession metadata when the plans directory is missing", async () => {
    const cwd = await commandWorkspace();
    await writeFile(join(cwd, ".pi", "subsessions.json"), JSON.stringify({ [PLAN_ID]: planMetadata() }));

    expect(await getPlanCompletions(cwd, "parent-session", "")).toBeNull();
  });

  it("exposes only saved plan files for the current parent, regardless of profile", async () => {
    const cwd = await commandWorkspace();
    await storePlans(cwd, {
      [PLAN_ID]: { ...planMetadata("cache_strategy"), agent: "reviewer" },
      foreign: planMetadata("other_session", "other-parent"),
      documenter: { ...planMetadata("documentation"), agent: "documenter" },
    });
    await unlink(join(cwd, ".pi", "plans", "documenter.md"));
    await mkdir(join(cwd, ".pi", "plans", "documenter.md"));

    expect(await getPlanCompletions(cwd, "parent-session", "")).toEqual([
      { value: PLAN_ID, label: "cache_strategy", data: { subsessionId: PLAN_ID } },
    ]);
  });

  it("lists plans by name, sorted by name", async () => {
    const cwd = await commandWorkspace();
    await storePlans(cwd, {
      third: planMetadata("untitled_20261214093015"),
      first: planMetadata("migrate_auth_module"),
      second: planMetadata("cache_strategy"),
    });

    expect((await getPlanCompletions(cwd, "parent-session", ""))?.map((item) => [item.value, item.label])).toEqual([
      ["second", "cache_strategy"], ["first", "migrate_auth_module"], ["third", "untitled_20261214093015"],
    ]);
  });

  it("lists a plan saved in the old format by its session id", async () => {
    const cwd = await commandWorkspace();
    await storePlans(cwd, { [PLAN_ID]: planMetadata() });
    const legacy = { agent: "planner", pid: "parent-session", title: "Saved plan", usage: { input: 0, output: 0, toolCalls: 0, cost: { total: 0 } } };
    await writeFile(join(cwd, ".pi", "subsessions.json"), JSON.stringify({ [PLAN_ID]: legacy }));

    expect(await getPlanCompletions(cwd, "parent-session", "")).toEqual([
      { value: PLAN_ID, label: PLAN_ID, data: { subsessionId: PLAN_ID } },
    ]);
  });

  it.each(["", "  ", "01900000", "CACHE", " strategy "])("completes matching prefix %j", async (prefix) => {
    const cwd = await commandWorkspace();
    await storePlans(cwd, { [PLAN_ID]: planMetadata("cache_strategy") });

    expect(await getPlanCompletions(cwd, "parent-session", prefix)).toEqual([
      { value: PLAN_ID, label: "cache_strategy", data: { subsessionId: PLAN_ID } },
    ]);
  });

  it("returns null when neither ID prefix nor name matches", async () => {
    const cwd = await commandWorkspace();
    await storePlans(cwd, { [PLAN_ID]: planMetadata("cache_strategy") });

    expect(await getPlanCompletions(cwd, "parent-session", "missing")).toBeNull();
    expect(await getPlanCompletions(cwd, "parent-session", PLAN_ID.slice(-8))).toBeNull();
  });

  it.each(["{broken", "[]", "null"])("surfaces invalid storage %j", async (content) => {
    const cwd = await commandWorkspace();
    await writeFile(join(cwd, ".pi", "subsessions.json"), content);

    await expect(getPlanCompletions(cwd, "parent-session", "")).rejects.toBeInstanceOf(Error);
  });

  it("does not disguise storage read failures as an empty list", async () => {
    const cwd = await commandWorkspace();
    await mkdir(join(cwd, ".pi", "subsessions.json"));

    await expect(getPlanCompletions(cwd, "parent-session", "")).rejects.toBeInstanceOf(Error);
  });

  it("surfaces plan-directory read failures", async () => {
    const cwd = await commandWorkspace();
    await writeFile(join(cwd, ".pi", "subsessions.json"), JSON.stringify({ [PLAN_ID]: planMetadata() }));
    await rm(join(cwd, ".pi", "plans"), { recursive: true });
    await writeFile(join(cwd, ".pi", "plans"), "not a directory");

    await expect(getPlanCompletions(cwd, "parent-session", "")).rejects.toMatchObject({ code: "ENOTDIR" });
  });
});
