import type { ContextUsage, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PromptQueue } from "../prompt.js";
import type { AppState } from "../state.js";

export type Outcome = "done" | "error" | "aborted";
export type StopCause = "agent" | "user" | "interrupt";

export interface Task {
  name: string;
  task: string;
  agent?: string;
}

export type Entry =
  | { kind: "task" | "steer"; text: string }
  | {
      kind: "call";
      id: string;
      name: string;
      summary: string;
      startedAt: number;
      status: "running" | "done" | "error";
    };

export interface Activity {
  state: "running" | "waiting";
  startedAt: number;
  entries: Entry[];
  cost: number;
  context?: ContextUsage;
}

export interface Subagent extends Activity {
  name: string;
  agent: string;
}

export interface Usage {
  input: number;
  output: number;
  cost: number;
}

export interface Member {
  name: string;
  agent: string;
  outcome: Outcome;
  stopCause?: StopCause;
  output: string;
  usage: Usage;
}

export interface OpenRequest {
  ctx: ExtensionContext;
  state: AppState;
  agent: string;
  id?: string;
  name?: string;
  prompts?: PromptQueue;
}

export interface RunResult {
  outcome: Outcome;
  output: string;
  usage: Usage;
}

export type RunEvent =
  | { type: "tool_start"; id: string; name: string; summary: string }
  | { type: "tool_end"; id: string; error: boolean }
  | { type: "usage"; cost: number; context?: ContextUsage }
  | { type: "prompts"; open: number };

export interface Subsession {
  readonly id: string;
  run(input: string): Promise<RunResult>;
  steer(message: string): Promise<void>;
  abort(): Promise<void>;
  subscribe(listener: (event: RunEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface StoreRecord {
  agent: string;
  pid: string;
  by: "agent" | "user";
  name: string;
  usage: Usage;
}

export interface Store {
  find(id: string): Promise<StoreRecord | undefined>;
  named(pid: string): Promise<Map<string, { id: string; agent: string }>>;
  save(id: string, record: StoreRecord): Promise<void>;
  remove(id: string): Promise<void>;
  file(id: string): Promise<{ path: string; dir: string } | undefined>;
}
