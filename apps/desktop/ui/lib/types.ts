/**
 * The UI's view of the wire (PLAN.md §11.3).
 *
 * Re-exported from the server's protocol module so there is exactly one
 * definition: a protocol change is a compile error in the UI, not a runtime
 * surprise.
 */

export type {
  AgentResolvedResponse,
  AgentsResponse,
  BlockKind,
  ClientMsg,
  CommandsResponse,
  CompleteRequest,
  CompleteResponse,
  CreateSessionRequest,
  CronResponse,
  ExtensionsResponse,
  InvalidateTarget,
  McpStatusResponse,
  MetaResponse,
  ModelsResponse,
  PluginsResponse,
  RecordsResponse,
  ServerMsg,
  SessionsResponse,
  SettingsResponse,
  SkillsResponse,
  SpendResponse,
  WireCommandSpec,
} from "../../src/server/protocol.ts";

export type { ContentPart, Cost, ModelInfo, ModelRef, Usage } from "@cobble/ai";
export type { AskAnswer, AskRequest, ToolResult } from "@cobble/loop";
export type {
  Attachment,
  CommandOutcome,
  CronJob,
  ExtensionInfo,
  PermissionDecision,
  PermissionRule,
  SessionInfo,
  SessionRecord,
  Settings,
} from "@cobble/core";
export type { SkillMeta } from "@cobble/skills";
export type { ProfileInfo, ResolvedProfile } from "@cobble/agent";

/** A block being streamed, before its record arrives (§11.2). */
export interface PendingBlock {
  blockId: string;
  kind: "text" | "reasoning" | "tool-args";
  text: string;
  meta?: { toolName?: string; toolCallId?: string };
  /** Closed blocks stop showing the caret but stay until the record lands. */
  done: boolean;
}

export interface PendingAsk {
  askId: string;
  sessionId: string;
  request: import("@cobble/loop").AskRequest;
}

export interface PendingPermission {
  permId: string;
  sessionId: string;
  toolName: string;
  summary: string;
  alwaysCaption: string;
  /** The call awaiting approval, so its card opens while it waits. */
  toolCallId?: string;
}

export interface SessionCost {
  usage: import("@cobble/ai").Usage;
  cost: import("@cobble/ai").Cost;
  contextRatio: number;
}

export type WsStatus = "connecting" | "open" | "closed";
