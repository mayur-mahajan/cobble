/**
 * WebSocket bridge (PLAN.md §11.2).
 *
 * Owns one `AgentHandle` per active session, translates LoopEvents into frames,
 * and routes answers back into the Ask and Permission services.
 *
 * Deltas are coalesced per animation frame (§15.3): a fast model produces far
 * more events than a UI can paint, and batching them server-side keeps the
 * socket quiet without the UI having to throttle.
 */

import type { Context, Disposer } from "@cobble/kernel";
import { AgentHandle, type LoopEvent } from "@cobble/loop";
import { type Attachment, createRecorder, estimateTokens } from "@cobble/core";
import type { ContentPart } from "@cobble/ai";
import { type BlockKind, type ClientMsg, parseClientMsg, type ServerMsg } from "./protocol.ts";

/** Coalescing window — one paint frame at 60fps. */
const DELTA_FLUSH_MS = 16;

export interface Connection {
  send(message: ServerMsg): void;
  close(): void;
}

/** One browser/webview connection and everything it is subscribed to. */
class Client {
  readonly subscriptions = new Set<string>();
  private readonly pending = new Map<
    string,
    { kind: BlockKind; sessionId: string; text: string }
  >();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly socket: WebSocket) {}

  send(message: ServerMsg): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      // The socket closed between the readyState check and the send.
    }
  }

  /** Queue a delta; flushed on the next frame so bursts become one frame. */
  queueDelta(sessionId: string, blockId: string, kind: BlockKind, delta: string): void {
    const existing = this.pending.get(blockId);
    if (existing) existing.text += delta;
    else this.pending.set(blockId, { kind, sessionId, text: delta });

    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, DELTA_FLUSH_MS);
  }

  /** Send everything queued. Called before any frame that must follow the text. */
  flush(): void {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    for (const [blockId, entry] of batch) {
      this.send({
        type: "delta",
        sessionId: entry.sessionId,
        blockId,
        kind: entry.kind,
        delta: entry.text,
      });
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.flushTimer);
    this.pending.clear();
  }
}

interface SessionRuntime {
  agent: AgentHandle;
  record: (event: LoopEvent) => Promise<void>;
  unbindProfile: Disposer;
  /** Blocks opened by the current step, so an abort can close them. */
  openBlocks: Set<string>;
  /** Tail of this session's record writes, for reads that must follow them. */
  chain: RecordChain;
}

/**
 * Records are written in event order, and `turn-state: idle` is held until the
 * chain drains — so "idle" means the durable plane is complete. A UI that
 * refetches on idle would otherwise race the last record.
 */
type RecordChain = { promise: Promise<void> };

export class WsBridge {
  private readonly clients = new Set<Client>();
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly disposers: Disposer[] = [];
  /** Once torn down, late events from an in-flight turn are dropped. */
  private disposed = false;

  constructor(private readonly ctx: Context) {
    this.wireServiceEvents();
  }

  /** Attach a new socket. Returns a disposer that detaches it. */
  attach(socket: WebSocket): Disposer {
    const client = new Client(socket);
    this.clients.add(client);

    socket.addEventListener("message", (event) => {
      const message = parseClientMsg(String(event.data));
      if (!message) {
        client.send({ type: "error", code: "E_BAD_FRAME", message: "malformed frame" });
        return;
      }
      void this.handle(client, message).catch((error) => {
        client.send({
          type: "error",
          code: "E_HANDLER",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    });

    const detach = () => {
      client.close();
      this.clients.delete(client);
    };
    socket.addEventListener("close", detach);
    socket.addEventListener("error", detach);
    return detach;
  }

  /** Broadcast to every client subscribed to a session. */
  private toSession(sessionId: string, message: ServerMsg, flushFirst = true): void {
    for (const client of this.clients) {
      if (!client.subscriptions.has(sessionId)) continue;
      if (flushFirst) client.flush();
      client.send(message);
    }
  }

  private toAll(message: ServerMsg): void {
    for (const client of this.clients) client.send(message);
  }

  /** Bridge the services' runtime events onto the socket. */
  private wireServiceEvents(): void {
    const { ctx } = this;

    this.disposers.push(
      ctx.on("session/record", (sessionId, record) => {
        this.toSession(sessionId, { type: "record", sessionId, record });
      }),
      ctx.on("ask/pending", (askId, request, sessionId) => {
        this.toSession(sessionId, { type: "ask", askId, sessionId, request });
      }),
      ctx.on("permission/pending", (request) => {
        this.toSession(request.sessionId, {
          type: "permission",
          permId: request.permId,
          sessionId: request.sessionId,
          toolName: request.toolName,
          summary: request.summary,
          alwaysCaption: request.generalized.specifier
            ? `always: ${request.generalized.specifier}`
            : `always: ${request.generalized.tool}`,
          toolCallId: request.toolCallId,
        });
      }),
      ctx.on("session/created", () => this.toAll({ type: "invalidate", what: "sessions" })),
      ctx.on("session/deleted", (sessionId) => {
        void this.closeSession(sessionId);
        this.toAll({ type: "invalidate", what: "sessions" });
      }),
      ctx.on("skills/changed", () => {
        this.toAll({ type: "invalidate", what: "skills" });
        this.toAll({ type: "invalidate", what: "commands" });
      }),
      ctx.on("agents/changed", () => this.toAll({ type: "invalidate", what: "agents" })),
      ctx.on("cron/changed", () => this.toAll({ type: "invalidate", what: "cron" })),
      ctx.on("mcp/changed", () => {
        this.toAll({ type: "invalidate", what: "mcp" });
        this.toAll({ type: "invalidate", what: "commands" });
      }),
      ctx.on("extension/loaded", () => this.toAll({ type: "invalidate", what: "extensions" })),
      ctx.on("extension/unloaded", () => this.toAll({ type: "invalidate", what: "extensions" })),
      ctx.on("extension/error", (name, error) => {
        this.toAll({ type: "invalidate", what: "extensions" });
        this.toAll({ type: "notify", level: "error", text: `Extension ${name} · ${error}` });
      }),
      ctx.on("settings/changed", () => this.toAll({ type: "invalidate", what: "settings" })),
      ctx.on("cron/completed", (job, sessionId, status) => {
        this.toAll({ type: "invalidate", what: "sessions" });
        this.toAll({
          type: "notify",
          level: status === "ok" ? "info" : "error",
          text: `${job.name} · ${status}`,
        });
        void sessionId;
      }),
    );
  }

  private async handle(client: Client, message: ClientMsg): Promise<void> {
    switch (message.type) {
      case "ping":
        client.send({ type: "pong", id: message.id });
        return;

      case "subscribe": {
        client.subscriptions.add(message.sessionId);
        // Replay the durable plane, then live events follow. A reconnect
        // therefore never loses state (§11.2).
        const records = await this.ctx.sessions.read(message.sessionId);
        for (const record of records) {
          client.send({ type: "record", sessionId: message.sessionId, record });
        }
        const runtime = this.runtimes.get(message.sessionId);
        client.send({
          type: "turn-state",
          sessionId: message.sessionId,
          state: runtime?.agent.state === "running" ? "running" : "idle",
        });
        await this.sendCost(message.sessionId);
        return;
      }

      case "unsubscribe":
        client.subscriptions.delete(message.sessionId);
        return;

      case "prompt":
        await this.prompt(message.sessionId, message.parts, message.attachments);
        return;

      case "steer": {
        const runtime = await this.runtime(message.sessionId);
        runtime.agent.steer(message.parts);
        return;
      }

      case "abort": {
        this.runtimes.get(message.sessionId)?.agent.abort();
        // A turn parked on a question does not notice an abort by itself: the
        // tool is awaiting an answer that will now never come. Release both
        // seams so the turn can actually end.
        this.ctx.ask.cancel(message.sessionId);
        this.ctx.permissions.cancel(message.sessionId);
        return;
      }

      case "command":
        await this.command(message.sessionId, message.input);
        return;

      case "ask-answer":
        this.ctx.ask.answer(message.askId, message.answer);
        return;

      case "permission-answer":
        this.ctx.permissions.answer(message.permId, message.decision);
        return;
    }
  }

  /** Run a command, then act on its outcome (§8.2). */
  private async command(sessionId: string, input: string): Promise<void> {
    const outcome = await this.ctx.commands.execute(input, sessionId);
    this.toSession(sessionId, { type: "command-outcome", sessionId, outcome });

    // A `prompt` outcome is how a skill starts a turn.
    if (outcome.kind === "prompt") await this.prompt(sessionId, outcome.parts);
  }

  private async prompt(
    sessionId: string,
    parts: ContentPart[],
    attachments?: Attachment[],
  ): Promise<void> {
    const runtime = await this.runtime(sessionId);

    // The person's own message is recorded before the turn opens, so a crash
    // mid-turn still leaves what they asked for on disk.
    await this.ctx.sessions.append(sessionId, {
      type: "user",
      message: { role: "user", content: parts },
      attachments,
    });

    runtime.agent.send(parts).catch((error) => {
      this.toSession(sessionId, {
        type: "error",
        code: "E_TURN",
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** Get (or create) the runtime for a session, binding its profile. */
  private async runtime(sessionId: string): Promise<SessionRuntime> {
    const existing = this.runtimes.get(sessionId);
    if (existing) return existing;

    const info = await this.ctx.sessions.info(sessionId);
    if (!info) throw new Error(`no session ${sessionId}`);

    const projection = await this.ctx.sessions.project(sessionId);
    const resolved = this.ctx.agents.resolve(info.profile);
    const unbindProfile = this.ctx.agents.bind(sessionId, info.profile);

    const openBlocks = new Set<string>();
    const record = createRecorder(this.ctx.sessions, sessionId);
    const chain: RecordChain = { promise: Promise.resolve() };

    const agent = new AgentHandle(
      this.ctx,
      {
        model: projection.model ?? info.model,
        // The agents plugin rewrites this per step; this is the seed.
        systemPrompt: resolved?.promptBody ?? "You are Cobble.",
        tools: this.ctx.tools.list(),
        cwd: info.cwd,
        sessionId,
        reasoning: resolved ? { effort: resolved.reasoning } : undefined,
        ask: (request) => this.ctx.ask.ask(sessionId, request),
      },
      {
        onEvent: (event) => {
          if (this.disposed) return;
          chain.promise = chain.promise
            .then(() => record(event))
            .catch(() => {
              // The store closes during teardown; a dropped tail record is
              // expected there and must not surface as an app error.
            });

          if (event.type === "turn-end") {
            // Hold the idle frame until every record for this turn is written.
            void chain.promise.then(() => this.emit(sessionId, event, openBlocks));
          } else {
            this.emit(sessionId, event, openBlocks);
          }
        },
        onError: (error) => {
          this.toSession(sessionId, {
            type: "error",
            code: "E_TURN",
            message: error instanceof Error ? error.message : String(error),
          });
        },
      },
    );

    agent.setMessages(projection.messages);

    const runtime: SessionRuntime = { agent, record, unbindProfile, openBlocks, chain };
    this.runtimes.set(sessionId, runtime);
    return runtime;
  }

  /** Translate one LoopEvent into frames. */
  private emit(sessionId: string, event: LoopEvent, openBlocks: Set<string>): void {
    if (this.disposed) return;
    switch (event.type) {
      case "turn-start":
        this.toSession(sessionId, { type: "turn-state", sessionId, state: "running" });
        return;

      case "step-start":
        this.toSession(sessionId, {
          type: "turn-state",
          sessionId,
          state: "running",
          stepIndex: event.index,
        });
        return;

      case "model":
        this.emitModelEvent(sessionId, event.event, openBlocks);
        return;

      case "tool-progress":
        this.toSession(sessionId, {
          type: "tool-progress",
          sessionId,
          toolCallId: event.toolCallId,
          text: event.update.text,
        });
        return;

      case "step-end":
        // Deferred behind the record chain: the recorder writes this step's
        // assistant record on this very event, and a projection read that beats
        // it reports the *previous* total — zero, on a session's first turn.
        void this.afterRecords(sessionId, () => this.sendCost(sessionId));
        return;

      case "turn-end":
        // Close anything the model left open (an abort mid-block).
        for (const blockId of openBlocks) {
          this.toSession(sessionId, { type: "block-end", sessionId, blockId });
        }
        openBlocks.clear();
        this.toSession(sessionId, { type: "turn-state", sessionId, state: "idle" });
        // One last figure once everything for the turn is on disk, so the footer
        // settles on the true total rather than whatever the last step saw.
        void this.afterRecords(sessionId, () => this.sendCost(sessionId));
        if (event.reason === "max-steps") {
          this.toSession(sessionId, {
            type: "notify",
            level: "error",
            text: "Stopped after the step limit",
          });
        }
        return;

      default:
        return;
    }
  }

  /** Map one provider stream event onto the streaming plane. */
  private emitModelEvent(
    sessionId: string,
    inner: import("@cobble/ai").StreamEvent,
    openBlocks: Set<string>,
  ): void {
    switch (inner.type) {
      case "text-start":
      case "reasoning-start":
        openBlocks.add(inner.id);
        this.toSession(sessionId, {
          type: "block-start",
          sessionId,
          blockId: inner.id,
          kind: inner.type === "text-start" ? "text" : "reasoning",
        });
        return;

      case "text-delta":
        this.queue(sessionId, inner.id, "text", inner.delta);
        return;

      case "reasoning-delta":
        this.queue(sessionId, inner.id, "reasoning", inner.delta);
        return;

      case "tool-call-start":
        openBlocks.add(inner.id);
        this.toSession(sessionId, {
          type: "block-start",
          sessionId,
          blockId: inner.id,
          kind: "tool-args",
          meta: { toolName: inner.toolName, toolCallId: inner.toolCallId },
        });
        return;

      case "tool-call-delta":
        this.queue(sessionId, inner.id, "tool-args", inner.argsTextDelta);
        return;

      case "text-end":
      case "reasoning-end":
      case "tool-call-end":
        openBlocks.delete(inner.id);
        this.toSession(sessionId, { type: "block-end", sessionId, blockId: inner.id });
        return;

      case "error":
        this.toSession(sessionId, {
          type: "error",
          code: inner.error.code,
          message: inner.error.message,
        });
        return;

      default:
        return;
    }
  }

  private queue(sessionId: string, blockId: string, kind: BlockKind, delta: string): void {
    for (const client of this.clients) {
      if (client.subscriptions.has(sessionId)) client.queueDelta(sessionId, blockId, kind, delta);
    }
  }

  /** Push spend and context usage, which the status footer renders (§12.5). */
  /**
   * Run `fn` once every record queued for this session has been written.
   *
   * Anything that reads the projection has to wait: the recorder and the frame
   * emitter see the same event, and a read that wins the race reports the state
   * from *before* that event.
   */
  private afterRecords(sessionId: string, fn: () => void | Promise<void>): Promise<void> {
    const chain = this.runtimes.get(sessionId)?.chain;
    return Promise.resolve(chain?.promise).then(fn).catch(() => {
      // Teardown; a dropped cost frame is not worth surfacing.
    });
  }

  private async sendCost(sessionId: string): Promise<void> {
    if (this.disposed) return;
    // Read defensively: teardown withdraws the services while a turn may still
    // be unwinding.
    const sessions = this.ctx.get("sessions");
    if (!sessions) return;
    const projection = await sessions.project(sessionId).catch(() => undefined);
    if (!projection) return;

    const window = projection.model
      ? this.ctx.llm.catalog.contextWindow(projection.model)
      : undefined;
    const used = estimateTokens(projection.messages);

    this.toSession(sessionId, {
      type: "cost",
      sessionId,
      usage: projection.usage,
      cost: projection.totalCost,
      contextRatio: window ? Math.min(1, used / window) : 0,
    });
  }

  /** Drop a session's runtime (deleted, or the app is shutting down). */
  private async closeSession(sessionId: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    runtime.agent.abort();
    await runtime.agent.waitForIdle().catch(() => {});
    runtime.unbindProfile();
    this.runtimes.delete(sessionId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const sessionId of [...this.runtimes.keys()]) await this.closeSession(sessionId);
    for (const dispose of this.disposers.reverse()) dispose();
    for (const client of this.clients) client.close();
    this.clients.clear();
  }
}
