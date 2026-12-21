import { createServer } from "node:http";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SERVER_PORT = 4010;
export const PROVIDER = "surgent-e2e-http";
export const MODEL = "scripted";
export const SUBAGENT_TASK = "Depth: quick\nSurvey the notes";
export const SUBAGENT_ANSWER = "Notes surveyed: two files.";
export const STARTED_TEXT = "Survey started.";
export const FINAL_TEXT = "The survey found two files.";

const HOLD_DELAY = 300;
const STARTED = Symbol.for("surgent.e2e.server");

interface ChatMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string }> | null;
}

function readText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).map((part) => part.text ?? "").join("");
}

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return {
    id: "scripted", object: "chat.completion.chunk", created: 0, model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function say(text: string) {
  return [chunk({ role: "assistant", content: text }), chunk({}, "stop")];
}

function startSurvey() {
  const tasks = [{ name: "notes_survey", agent: "scout", task: SUBAGENT_TASK }];
  const call = { index: 0, id: "start", type: "function", function: { name: "subagents", arguments: JSON.stringify({ tasks }) } };
  return [chunk({ role: "assistant", tool_calls: [call] }), chunk({}, "tool_calls")];
}

export default async function (pi: ExtensionAPI) {
  const scope = globalThis as { [STARTED]?: boolean };
  if (scope[STARTED]) return;
  scope[STARTED] = true;

  const ended = Promise.withResolvers<void>();
  pi.on("agent_end", () => {
    setTimeout(ended.resolve, HOLD_DELAY);
  });

  const respond = async (messages: ChatMessage[]) => {
    const texts = messages.map(readText);
    const task = messages.find((message) => message.role === "user");
    if (task && readText(task).startsWith(SUBAGENT_TASK)) {
      await ended.promise;
      return say(SUBAGENT_ANSWER);
    }
    const result = texts.find((text) => text.startsWith("<subagent "));
    if (result) {
      const expected = `<subagent name="scout::notes_survey" outcome="done">\n${SUBAGENT_ANSWER}\n</subagent>`;
      return say(result === expected ? FINAL_TEXT : `Unexpected result: ${result}`);
    }
    return messages.some((message) => message.role === "tool") ? say(STARTED_TEXT) : startSurvey();
  };

  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; });
    request.on("end", () => {
      void respond((JSON.parse(body) as { messages: ChatMessage[] }).messages).then((chunks) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const item of chunks) response.write(`data: ${JSON.stringify(item)}\n\n`);
        response.end("data: [DONE]\n\n");
      });
    });
  });
  await new Promise<void>((resolve) => { server.listen(SERVER_PORT, "127.0.0.1", resolve); });
  server.unref();
  pi.on("session_shutdown", () => {
    server.closeAllConnections();
    server.close();
  });
}
