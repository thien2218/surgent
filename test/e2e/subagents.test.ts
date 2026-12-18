import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FINAL_TEXT, MODEL, PROVIDER, SERVER_PORT, STARTED_TEXT, SUBAGENT_ANSWER } from "../fixtures/subagents-server.js";
import { cliPath, packageRoot, setupCli } from "../helpers/cli.js";

const serverPath = join(packageRoot, "test", "fixtures", "subagents-server.ts");
const WITH_LOOPBACK = 'ip link set lo up && exec "$0" "$@"';

async function runSurvey(mode: string[]) {
  const fixture = await setupCli();
  const agentDir = join(fixture.home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      [PROVIDER]: {
        baseUrl: `http://127.0.0.1:${SERVER_PORT}/v1`, api: "openai-completions", apiKey: "fake-e2e-key",
        models: [{ id: MODEL, name: "Offline scripted model", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 4096 }],
      },
    },
  }));
  return fixture.run("sh", [
    "-c", WITH_LOOPBACK, process.execPath, cliPath, ...mode, "--provider", PROVIDER, "--model", MODEL,
    "--no-session", "--extension", serverPath, "Survey the notes",
  ]);
}

describe("background subagents in print and JSON modes", () => {
  it("prints the answer the main agent gives after the subagent's result", async () => {
    const result = await runSurvey(["--print"]);

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${FINAL_TEXT}\n`);
  }, 120_000);

  it("holds the run after the main agent's turn until the result is delivered and answered", async () => {
    const result = await runSurvey(["--mode", "json"]);

    expect(result.status, result.stderr).toBe(0);
    const events = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
      type: string; aborted?: boolean; entry?: { type: string; customType: string; content: string };
      message?: { role: string; content: Array<{ type: string; text?: string }> };
    });
    const steps = events.flatMap((event) => {
      if (event.type === "agent_end" || event.type === "agent_settled") return [event.type];
      if (event.type === "entry_appended" && event.entry?.type === "custom_message") return [`${event.entry.customType}: ${event.entry.content}`];
      if (event.type !== "message_end" || event.message?.role !== "assistant") return [];
      return event.message.content.flatMap((part) => (part.type === "text" ? [`assistant: ${part.text}`] : []));
    });
    expect(steps).toEqual([
      `assistant: ${STARTED_TEXT}`,
      "agent_end",
      `subagents: Subagents finished (1)\n\n<subagent name="scout::notes_survey" outcome="done">\n${SUBAGENT_ANSWER}\n</subagent>`,
      `assistant: ${FINAL_TEXT}`,
      "agent_end",
      "agent_settled",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });
  }, 120_000);
});
