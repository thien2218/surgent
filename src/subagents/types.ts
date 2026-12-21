import type { ContextUsage, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PromptQueue } from "../prompt.js";
import type { AppState } from "../state.js";

export type Outcome = "done" | "error" | "aborted";
export type StopCause = "agent" | "user" | "interrupt";
export type Sender = "agent" | "user";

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
  steers?: string[];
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

export interface PromptView {
  queue: PromptQueue;
  cancel(): void;
}

export interface RunResult {
  outcome: Outcome;
  output: string;
  usage: Usage;
}

export interface Subsession {
  readonly id: string;
  run(input: string): Promise<RunResult>;
  steer(message: string): Promise<void>;
  interrupt(message: string): void;
  abort(): Promise<void>;
  activity(): Activity;
  subscribe(listener: () => void): () => void;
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
  list(): Promise<Map<string, StoreRecord>>;
  named(pid: string): Promise<Map<string, { id: string; agent: string }>>;
  save(id: string, record: StoreRecord): Promise<void>;
  remove(...ids: string[]): Promise<void>;
  file(id: string): Promise<{ path: string; dir: string } | undefined>;
}

export interface Host {
  ctx: ExtensionContext;
  state: AppState;
}

export interface Listed {
  name: string;
  agent: string;
  state: "idle" | "running" | "waiting";
}

export interface PoolOptions {
  store: Store;
  prompts: PromptQueue;
  open(request: OpenRequest, store: Store): Promise<Subsession>;
  profiles(): Promise<Set<string>>;
}

export interface Facts {
  profiles: Set<string>;
  stored: Set<string>;
  active: Set<string>;
}

export type PoolEvent =
  | { type: "change" }
  | { type: "idle"; member: Member }
  | { type: "group"; members: Member[] };

export interface Pool {
  list(): readonly Subagent[];
  roster(host: Host): Promise<Listed[]>;
  start(tasks: Task[], host: Host): Promise<void>;
  steer(name: string, message: string, sender?: Sender): Promise<void>;
  interrupt(name: string, message: string): void;
  stop(name: string, cause: StopCause): void;
  stopAll(cause: StopCause): void;
  subscribe(listener: (event: PoolEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface Delivery {
  deliver(members: Member[]): void;
  dispose(): void;
}

export type Panel =
  | { mode: "normal" }
  | { mode: "selecting"; name: string }
  | { mode: "target"; name: string };

export type PanelAction =
  | { type: "toggle" }
  | { type: "up" }
  | { type: "down" }
  | { type: "open" }
  | { type: "back" }
  | { type: "idle"; name: string };

export interface Runtime {
  prompts: PromptQueue;
  pool: Pool;
  delivery: Delivery;
  panel: Panel;
}
