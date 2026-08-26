/**
 * UI ↔ harness protocol (PLAN.md §11.2) — the single source of truth.
 *
 * The UI imports these types directly, so a change to the wire format is a type
 * error on both sides rather than a runtime surprise.
 *
 * Two planes, deliberately distinct (§1.2.5):
 *  - **records** are durable. The UI's feed is built from them, and a reconnect
 *    replays them. Nothing is lost by dropping the socket.
 *  - **deltas** are ephemeral. They paint tokens into a pending bubble that is
 *    replaced by its record when the record arrives.
 */

import type { ContentPart, Cost, ModelInfo, ModelRef, Usage } from "@cobble/ai";
import type { AskAnswer, AskRequest } from "@cobble/loop";
import type {
  Attachment,
  CommandOutcome,
  CommandSpec,
  CronJob,
  ExtensionInfo,
  PermissionDecision,
  SessionInfo,
  SessionRecord,
  Settings,
} from "@cobble/core";
import type { SkillMeta } from "@cobble/skills";
import type { ProfileInfo, ResolvedProfile } from "@cobble/agent";

export const PROTOCOL_VERSION = 1;

// ── WebSocket: client → server ────────────────────────────────────────────────

export type ClientMsg =
  | {
    id: string;
    type: "prompt";
    sessionId: string;
    parts: ContentPart[];
    attachments?: Attachment[];
  }
  | { id: string; type: "steer"; sessionId: string; parts: ContentPart[] }
  | { id: string; type: "abort"; sessionId: string }
  | { id: string; type: "command"; sessionId: string; input: string }
  | { id: string; type: "ask-answer"; askId: string; answer: AskAnswer }
  | { id: string; type: "permission-answer"; permId: string; decision: PermissionDecision }
  /** Replays the session's records, then streams live events. */
  | { id: string; type: "subscribe"; sessionId: string }
  | { id: string; type: "unsubscribe"; sessionId: string }
  | { id: string; type: "ping" };

// ── WebSocket: server → client ────────────────────────────────────────────────

export type BlockKind = "text" | "reasoning" | "tool-args";

export type ServerMsg =
  /** Durable plane — the UI's main feed. */
  | { type: "record"; sessionId: string; record: SessionRecord }
  /** Ephemeral streaming plane. */
  | { type: "delta"; sessionId: string; blockId: string; kind: BlockKind; delta: string }
  | { type: "block-start"; sessionId: string; blockId: string; kind: string; meta?: unknown }
  | { type: "block-end"; sessionId: string; blockId: string }
  | { type: "turn-state"; sessionId: string; state: "running" | "idle"; stepIndex?: number }
  | { type: "ask"; askId: string; sessionId: string; request: AskRequest }
  | {
    type: "permission";
    permId: string;
    sessionId: string;
    toolName: string;
    summary: string;
    /** Caption for the "Always allow" button, e.g. "always: git *". */
    alwaysCaption: string;
    /** The call awaiting approval, so its card can open while it waits. */
    toolCallId?: string;
  }
  | { type: "tool-progress"; sessionId: string; toolCallId: string; text?: string }
  | {
    type: "cost";
    sessionId: string;
    usage: Usage;
    cost: Cost;
    /** 0–1 fraction of the model's context window in use. */
    contextRatio: number;
  }
  | { type: "notify"; level: "info" | "error"; text: string }
  | { type: "command-outcome"; sessionId: string; outcome: CommandOutcome }
  /** Something the sidebar mirrors changed (sessions, skills, agents, cron, MCP). */
  | { type: "invalidate"; what: InvalidateTarget }
  | { type: "error"; message: string; code: string }
  /** Reply to `ping`, so the client can measure liveness. */
  | { type: "pong"; id: string };

export type InvalidateTarget =
  | "sessions"
  | "skills"
  | "agents"
  | "commands"
  | "cron"
  | "mcp"
  | "extensions"
  | "settings";

// ── REST ──────────────────────────────────────────────────────────────────────

export interface MetaResponse {
  name: string;
  version: string;
  protocol: number;
  home: string;
  workspace: string;
  /** The OS home directory, so a UI can render paths as `~/...`. */
  userHome: string;
  /** Present when running inside the desktop shell rather than a browser. */
  desktop: boolean;
}

export interface CreateSessionRequest {
  profile?: string;
  cwd?: string;
  model?: ModelRef;
  title?: string;
}

export interface SessionsResponse {
  sessions: SessionInfo[];
}

export interface RecordsResponse {
  sessionId: string;
  records: SessionRecord[];
  /** Effective model on the current path, for the status footer. */
  model?: ModelRef;
  usage: Usage;
  cost: Cost;
  contextRatio: number;
}

export interface AgentsResponse {
  profiles: ProfileInfo[];
  invalid: Array<{ name: string; dir: string; error: string }>;
  /** Locked base capability set, rendered with a lock in the editor (§13.2). */
  baseTools: string[];
  defaultProfile: string;
}

export interface AgentResolvedResponse {
  resolved: ResolvedProfile;
}

export interface SkillsResponse {
  skills: SkillMeta[];
  problems: Array<{ path: string; message: string }>;
}

export interface ModelsResponse {
  models: ModelInfo[];
  /** Providers that actually have a key configured. */
  configured: string[];
}

export interface CommandsResponse {
  commands: CommandSpec[];
}

export interface CompleteRequest {
  input: string;
  sessionId: string;
}

export interface CompleteResponse {
  completions: string[];
}

export interface SettingsResponse {
  settings: Settings;
  /** Which provider ids have a stored secret; never the secrets (§13.1). */
  credentials: string[];
  /** Where secrets are kept: `macos-keychain`, `secret-service`, `dpapi`, `file`. */
  secretBackend: string;
  /** Why the platform keychain is not in use, when it is not. */
  secretBackendReason?: string;
}

export interface SpendResponse {
  /** Lifetime spend per provider, newest activity first. */
  providers: Array<{
    provider: string;
    cost: Cost;
    usage: Usage;
    messages: number;
    firstAt: string;
    updatedAt: string;
  }>;
}

export interface McpStatusResponse {
  servers: Array<{
    name: string;
    status: { state: string; toolCount?: number; promptCount?: number; reason?: string };
    tools: string[];
    prompts: string[];
  }>;
}

export interface CronResponse {
  jobs: Array<CronJob & { nextRun?: string; scheduleText: string }>;
  paused: boolean;
}

export interface ExtensionsResponse {
  extensions: ExtensionInfo[];
}

export interface PluginsResponse {
  /** Fiber tree for the plugin inspector (§13.3). */
  tree: unknown;
}

/** Serialise a command spec for the wire: functions cannot cross it. */
export interface WireCommandSpec {
  name: string;
  description: string;
  argumentHint?: string;
  subcommands?: WireCommandSpec[];
  args?: Array<
    {
      name: string;
      description: string;
      required?: boolean;
      variadic?: boolean;
      hasCompletion: boolean;
    }
  >;
}

export function toWireCommand(spec: CommandSpec): WireCommandSpec {
  return {
    name: spec.name,
    description: spec.description,
    argumentHint: spec.argumentHint,
    subcommands: spec.subcommands?.map(toWireCommand),
    args: spec.args?.map((arg) => ({
      name: arg.name,
      description: arg.description,
      required: arg.required,
      variadic: arg.variadic,
      hasCompletion: typeof arg.complete === "function",
    })),
  };
}

/** Parse a client frame, returning undefined for anything malformed. */
export function parseClientMsg(data: string): ClientMsg | undefined {
  try {
    const parsed = JSON.parse(data) as ClientMsg;
    if (typeof parsed?.type !== "string" || typeof parsed?.id !== "string") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
