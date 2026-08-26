/**
 * UI state (PLAN.md §11.3).
 *
 * The thread renders from **records**; deltas paint into `pendingBlocks`, which
 * are cleared when the assistant record for that step arrives. That is what
 * makes a reconnect free: resubscribe, replay records, done.
 */

import { create } from "zustand";
import { api } from "./api.ts";
import { WsClient } from "./ws.ts";
import type {
  ContentPart,
  CronResponse,
  ExtensionInfo,
  McpStatusResponse,
  MetaResponse,
  PendingAsk,
  PendingBlock,
  PendingPermission,
  PermissionDecision,
  ProfileInfo,
  ServerMsg,
  SessionCost,
  SessionInfo,
  SessionRecord,
  Settings,
  SkillMeta,
  WireCommandSpec,
  WsStatus,
} from "./types.ts";

export type RailPanel = "skills" | "mcp" | "extensions" | "tasks" | "plugins" | null;
export type Overlay = { kind: "settings" } | { kind: "agents"; name?: string } | null;

export interface Store {
  // ── connection ──────────────────────────────────────────────────────────
  ws?: WsClient;
  wsStatus: WsStatus;
  meta?: MetaResponse;

  // ── sessions ────────────────────────────────────────────────────────────
  sessions: SessionInfo[];
  activeSessionId?: string;
  recordsBySession: Record<string, SessionRecord[]>;
  pendingBlocks: Record<string, PendingBlock[]>;
  turnState: Record<string, "running" | "idle">;
  costBySession: Record<string, SessionCost>;
  toolProgress: Record<string, string>;

  // ── interaction ─────────────────────────────────────────────────────────
  asks: PendingAsk[];
  permissions: PendingPermission[];
  notes: Array<{ id: string; level: "info" | "error"; text: string }>;

  // ── reference data ──────────────────────────────────────────────────────
  profiles: ProfileInfo[];
  baseTools: string[];
  defaultProfile: string;
  skills: SkillMeta[];
  commands: WireCommandSpec[];
  settings?: Settings;
  credentials: string[];
  /** Where secrets are stored, for the settings surface to report honestly. */
  secretBackend: string;
  secretBackendReason?: string;
  mcp: McpStatusResponse["servers"];
  cron: CronResponse;
  extensions: ExtensionInfo[];

  // ── chrome ──────────────────────────────────────────────────────────────
  rail: RailPanel;
  overlay: Overlay;
  theme: "light" | "dark";

  // ── actions ─────────────────────────────────────────────────────────────
  boot(): Promise<void>;
  refresh(
    what:
      | "sessions"
      | "agents"
      | "skills"
      | "commands"
      | "settings"
      | "mcp"
      | "cron"
      | "extensions",
  ): Promise<void>;
  openSession(sessionId: string): Promise<void>;
  newSession(profile?: string, cwd?: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  send(parts: ContentPart[]): void;
  steer(parts: ContentPart[]): void;
  runCommand(input: string): void;
  abort(): void;
  answerAsk(askId: string, answer: import("./types.ts").AskAnswer): void;
  answerPermission(permId: string, decision: PermissionDecision): void;
  dismissNote(id: string): void;
  setRail(panel: RailPanel): void;
  setOverlay(overlay: Overlay): void;
  applyTheme(preference: Settings["theme"]): void;
  handle(message: ServerMsg): void;
}

let noteSeq = 0;

export const useStore = create<Store>((set, get) => ({
  wsStatus: "connecting",
  sessions: [],
  recordsBySession: {},
  pendingBlocks: {},
  turnState: {},
  costBySession: {},
  toolProgress: {},
  asks: [],
  permissions: [],
  notes: [],
  profiles: [],
  baseTools: [],
  defaultProfile: "general",
  skills: [],
  commands: [],
  credentials: [],
  secretBackend: "file",
  mcp: [],
  cron: { jobs: [], paused: false },
  extensions: [],
  rail: null,
  overlay: null,
  theme: "light",

  async boot() {
    const ws = new WsClient({
      onMessage: (message) => get().handle(message),
      onStatus: (wsStatus) => set({ wsStatus }),
    });
    set({ ws });
    ws.connect();

    const [meta, sessions, agents, settings] = await Promise.all([
      api.meta(),
      api.sessions(),
      api.agents(),
      api.settings(),
    ]);

    set({
      meta,
      sessions: sessions.sessions,
      profiles: agents.profiles,
      baseTools: agents.baseTools,
      // `defaultProfile` is a setting, so it is read from settings — see the
      // note on `refresh("settings")`.
      defaultProfile: settings.settings.defaultProfile,
      settings: settings.settings,
      credentials: settings.credentials,
      secretBackend: settings.secretBackend,
      secretBackendReason: settings.secretBackendReason,
    });
    get().applyTheme(settings.settings.theme);

    // Reference data the chrome needs but the first paint does not block on.
    void get().refresh("skills");
    void get().refresh("commands");

    const first = sessions.sessions[0];
    if (first) await get().openSession(first.id);
  },

  async refresh(what) {
    switch (what) {
      case "sessions":
        set({ sessions: (await api.sessions()).sessions });
        return;
      case "agents": {
        const agents = await api.agents();
        // Deliberately not `defaultProfile`: it is a setting, and having two
        // writers is what let `/agent use` change it server-side while the
        // sidebar went on showing the old one.
        set({ profiles: agents.profiles, baseTools: agents.baseTools });
        return;
      }
      case "skills":
        set({ skills: (await api.skills()).skills });
        return;
      case "commands":
        set({ commands: (await api.commands()).commands as unknown as WireCommandSpec[] });
        return;
      case "settings": {
        const settings = await api.settings();
        set({
          settings: settings.settings,
          credentials: settings.credentials,
          secretBackend: settings.secretBackend,
          secretBackendReason: settings.secretBackendReason,
          // The agent new sessions start with is a setting like any other.
          // Anything that changes it — the switcher, `/agent use`, a hand-edited
          // settings.json — reaches the UI through this one path.
          defaultProfile: settings.settings.defaultProfile,
        });
        get().applyTheme(settings.settings.theme);
        return;
      }
      case "mcp":
        set({ mcp: (await api.mcp()).servers });
        return;
      case "cron":
        set({ cron: await api.cron() });
        return;
      case "extensions":
        set({ extensions: (await api.extensions()).extensions });
        return;
    }
  },

  async openSession(sessionId) {
    const { ws, activeSessionId } = get();
    if (activeSessionId && activeSessionId !== sessionId) ws?.unsubscribe(activeSessionId);

    set({ activeSessionId: sessionId });

    // Load through REST first so the thread paints immediately; the socket then
    // replays and takes over live.
    const response = await api.records(sessionId);
    set((state) => ({
      recordsBySession: { ...state.recordsBySession, [sessionId]: response.records },
      costBySession: {
        ...state.costBySession,
        [sessionId]: {
          usage: response.usage,
          cost: response.cost,
          contextRatio: response.contextRatio,
        },
      },
    }));
    ws?.subscribe(sessionId);
  },

  async newSession(profile, cwd) {
    const info = await api.createSession({ profile: profile ?? get().defaultProfile, cwd });
    await get().refresh("sessions");
    await get().openSession(info.id);
  },

  async deleteSession(sessionId) {
    await api.deleteSession(sessionId);
    set((state) => {
      const records = { ...state.recordsBySession };
      delete records[sessionId];
      return {
        recordsBySession: records,
        activeSessionId: state.activeSessionId === sessionId ? undefined : state.activeSessionId,
      };
    });
    await get().refresh("sessions");
    const next = get().sessions[0];
    if (next && !get().activeSessionId) await get().openSession(next.id);
  },

  send(parts) {
    const { ws, activeSessionId } = get();
    if (!ws || !activeSessionId) return;
    ws.send({ type: "prompt", sessionId: activeSessionId, parts });
  },

  steer(parts) {
    const { ws, activeSessionId } = get();
    if (!ws || !activeSessionId) return;
    ws.send({ type: "steer", sessionId: activeSessionId, parts });
  },

  runCommand(input) {
    const { ws, activeSessionId } = get();
    if (!ws || !activeSessionId) return;
    ws.send({ type: "command", sessionId: activeSessionId, input });
  },

  abort() {
    const { ws, activeSessionId } = get();
    if (!ws || !activeSessionId) return;
    ws.send({ type: "abort", sessionId: activeSessionId });
  },

  answerAsk(askId, answer) {
    get().ws?.send({ type: "ask-answer", askId, answer });
    set((state) => ({ asks: state.asks.filter((a) => a.askId !== askId) }));
  },

  answerPermission(permId, decision) {
    get().ws?.send({ type: "permission-answer", permId, decision });
    set((state) => ({ permissions: state.permissions.filter((p) => p.permId !== permId) }));
  },

  dismissNote(id) {
    set((state) => ({ notes: state.notes.filter((n) => n.id !== id) }));
  },

  setRail(rail) {
    set((state) => ({ rail: state.rail === rail ? null : rail }));
    if (rail === "mcp") void get().refresh("mcp");
    if (rail === "cron" as never || rail === "tasks") void get().refresh("cron");
    if (rail === "extensions") void get().refresh("extensions");
    if (rail === "skills") void get().refresh("skills");
  },

  setOverlay(overlay) {
    set({ overlay });
  },

  applyTheme(preference) {
    const dark = preference === "dark" ||
      (preference === "system" &&
        globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
    const theme = dark ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  handle(message) {
    switch (message.type) {
      case "record": {
        const { sessionId, record } = message;
        set((state) => {
          const existing = state.recordsBySession[sessionId] ?? [];
          if (existing.some((r) => r.id === record.id)) return state;

          // An assistant record supersedes the blocks that were streaming it.
          const pending = record.type === "assistant"
            ? { ...state.pendingBlocks, [sessionId]: [] }
            : state.pendingBlocks;

          return {
            recordsBySession: { ...state.recordsBySession, [sessionId]: [...existing, record] },
            pendingBlocks: pending,
          };
        });
        return;
      }

      case "block-start":
        set((state) => ({
          pendingBlocks: {
            ...state.pendingBlocks,
            [message.sessionId]: [
              ...(state.pendingBlocks[message.sessionId] ?? []),
              {
                blockId: message.blockId,
                kind: (message.kind as PendingBlock["kind"]) ?? "text",
                text: "",
                meta: message.meta as PendingBlock["meta"],
                done: false,
              },
            ],
          },
        }));
        return;

      case "delta":
        set((state) => {
          const blocks = state.pendingBlocks[message.sessionId] ?? [];
          const index = blocks.findIndex((b) => b.blockId === message.blockId);
          const next = [...blocks];
          if (index === -1) {
            next.push({
              blockId: message.blockId,
              kind: message.kind,
              text: message.delta,
              done: false,
            });
          } else {
            next[index] = { ...next[index]!, text: next[index]!.text + message.delta };
          }
          return {
            pendingBlocks: { ...state.pendingBlocks, [message.sessionId]: next },
          };
        });
        return;

      case "block-end":
        set((state) => ({
          pendingBlocks: {
            ...state.pendingBlocks,
            [message.sessionId]: (state.pendingBlocks[message.sessionId] ?? []).map((b) =>
              b.blockId === message.blockId ? { ...b, done: true } : b
            ),
          },
        }));
        return;

      case "turn-state":
        set((state) => ({
          turnState: { ...state.turnState, [message.sessionId]: message.state },
          // A finished turn leaves nothing streaming.
          pendingBlocks: message.state === "idle"
            ? { ...state.pendingBlocks, [message.sessionId]: [] }
            : state.pendingBlocks,
          toolProgress: message.state === "idle" ? {} : state.toolProgress,
          // A question only means something while its turn is running. Once the
          // turn ends — answered, aborted, or failed — anything still on screen
          // is stale and clicking it would answer nothing.
          asks: message.state === "idle"
            ? state.asks.filter((ask) => ask.sessionId !== message.sessionId)
            : state.asks,
          permissions: message.state === "idle"
            ? state.permissions.filter((p) => p.sessionId !== message.sessionId)
            : state.permissions,
        }));
        if (message.state === "idle") void get().refresh("sessions");
        return;

      case "ask":
        set((state) => ({
          asks: [...state.asks, {
            askId: message.askId,
            sessionId: message.sessionId,
            request: message.request,
          }],
        }));
        return;

      case "permission":
        set((state) => ({
          permissions: [...state.permissions, {
            permId: message.permId,
            sessionId: message.sessionId,
            toolName: message.toolName,
            summary: message.summary,
            alwaysCaption: message.alwaysCaption,
            toolCallId: message.toolCallId,
          }],
        }));
        return;

      case "tool-progress":
        set((state) => ({
          toolProgress: { ...state.toolProgress, [message.toolCallId]: message.text ?? "" },
        }));
        return;

      case "cost":
        set((state) => ({
          costBySession: {
            ...state.costBySession,
            [message.sessionId]: {
              usage: message.usage,
              cost: message.cost,
              contextRatio: message.contextRatio,
            },
          },
        }));
        return;

      case "command-outcome": {
        const { outcome } = message;
        if (outcome.kind === "message") {
          set((state) => ({
            notes: [...state.notes, {
              id: `n${++noteSeq}`,
              level: "info",
              text: outcome.text,
            }],
          }));
        } else if (outcome.kind === "ui") {
          if (outcome.view === "settings") set({ overlay: { kind: "settings" } });
          if (outcome.view === "agents") {
            set({ overlay: { kind: "agents", name: (outcome.props as { name?: string })?.name } });
          }
          if (outcome.view === "session") {
            const sessionId = (outcome.props as { sessionId?: string })?.sessionId;
            if (sessionId) void get().openSession(sessionId);
          }
        }
        return;
      }

      case "notify":
        set((state) => ({
          notes: [...state.notes, {
            id: `n${++noteSeq}`,
            level: message.level,
            text: message.text,
          }],
        }));
        return;

      case "error":
        set((state) => ({
          notes: [...state.notes, {
            id: `n${++noteSeq}`,
            level: "error",
            text: `${message.message}`,
          }],
        }));
        return;

      case "invalidate":
        void get().refresh(message.what as Parameters<Store["refresh"]>[0]);
        return;

      case "pong":
        return;
    }
  },
}));

/**
 * A shared empty array. A selector that returns a fresh `[]` produces a new
 * reference on every store read, which zustand treats as a change — and that is
 * an infinite render loop.
 */
export const EMPTY: never[] = [];

/** Records for the active session, in order. */
export function useActiveRecords(): SessionRecord[] {
  return useStore((state) =>
    state.activeSessionId ? state.recordsBySession[state.activeSessionId] ?? EMPTY : EMPTY
  );
}

export function useActiveSession(): SessionInfo | undefined {
  return useStore((state) => state.sessions.find((s) => s.id === state.activeSessionId));
}
