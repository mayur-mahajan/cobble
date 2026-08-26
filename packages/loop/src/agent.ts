/**
 * AgentHandle (PLAN.md §6.3) — the stateful wrapper the app layer drives.
 *
 * Owns the conversation's message list, the abort controller for the running
 * turn, and the follow-up queue. One handle per active session.
 *
 * Two ways to drive it:
 *  - `prompt(parts)` returns a generator the caller consumes (tests, scripts).
 *  - `send(parts)` runs the turn in the background and pushes every event to the
 *    `onEvent` sink (the app's WS bridge). This is what makes `steer` on an idle
 *    handle behave "same as prompt" per §6.3 — there is no generator to consume.
 *
 * Use one or the other per handle; `prompt()` does not also feed `onEvent`.
 */

import type { Context } from "@cobble/kernel";
import type { ChatMessage, ContentPart } from "@cobble/ai";
import { type LoopEvent, type LoopOptions, runTurn, type TurnStream } from "./loop.ts";
import { LoopError } from "./tool.ts";

export type AgentBase = Omit<LoopOptions, "messages" | "signal">;

export interface AgentHandleOptions {
  /** Sink for `send()`-driven turns. */
  onEvent?: (event: LoopEvent) => void;
  /** Reported when a background turn fails outright. */
  onError?: (error: unknown) => void;
}

export class AgentHandle {
  readonly ctx: Context;
  /** Mutable so `/model` and profile edits apply to the next turn (§8.2). */
  base: AgentBase;

  private readonly options: AgentHandleOptions;
  private _state: "idle" | "running" = "idle";
  private _messages: ChatMessage[] = [];
  private controller: AbortController | undefined;
  private active: TurnStream | undefined;
  private followUps: ContentPart[][] = [];
  private idleWaiters: Array<() => void> = [];

  constructor(ctx: Context, base: AgentBase, options: AgentHandleOptions = {}) {
    this.ctx = ctx;
    this.base = base;
    this.options = options;
  }

  get state(): "idle" | "running" {
    return this._state;
  }

  get messages(): ChatMessage[] {
    return this._messages;
  }

  /** Seed history when resuming a session from its JSONL projection. */
  setMessages(messages: ChatMessage[]): void {
    if (this._state === "running") {
      throw new LoopError("E_BUSY", "cannot replace history while a turn is running");
    }
    this._messages = [...messages];
  }

  /**
   * Run a turn for `parts`, then drain queued follow-ups as further turns.
   * Throws if a turn is already running — use `steer` or `followUp` instead.
   */
  prompt(parts: ContentPart[]): AsyncGenerator<LoopEvent> {
    if (this._state === "running") {
      throw new LoopError("E_BUSY", "a turn is already running; use steer() or followUp()");
    }
    this._state = "running";
    return this.drive(parts);
  }

  /** Start a turn in the background, pushing events to `onEvent`. */
  send(parts: ContentPart[]): Promise<void> {
    if (this._state === "running") {
      this.steer(parts);
      return Promise.resolve();
    }
    const stream = this.prompt(parts);
    return (async () => {
      try {
        for await (const event of stream) this.options.onEvent?.(event);
      } catch (error) {
        this.options.onError?.(error);
      }
    })();
  }

  private async *drive(first: ContentPart[]): AsyncGenerator<LoopEvent> {
    let pending: ContentPart[] | undefined = first;
    try {
      while (pending) {
        const userMessage: ChatMessage = { role: "user", content: pending };
        this._messages.push(userMessage);

        const controller = new AbortController();
        this.controller = controller;

        const stream = runTurn(this.ctx, {
          ...this.base,
          messages: this._messages,
          signal: controller.signal,
        });
        this.active = stream;

        try {
          for await (const event of stream) {
            if (event.type === "messages") this._messages.push(...event.appended);
            yield event;
          }
        } finally {
          this.active = undefined;
          this.controller = undefined;
        }

        pending = this.followUps.shift();
      }
    } finally {
      this._state = "idle";
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  /**
   * Inject content into the running turn, landing right after the current step's
   * tool results. On an idle handle this starts a turn instead (§6.3), which
   * requires an `onEvent` sink.
   */
  steer(parts: ContentPart[]): void {
    if (parts.length === 0) return;
    if (this._state === "running" && this.active) {
      this.active.steer(parts);
      return;
    }
    void this.send(parts);
  }

  /** Queue a turn to run after the current one ends. */
  followUp(parts: ContentPart[]): void {
    if (parts.length === 0) return;
    if (this._state === "running") this.followUps.push(parts);
    else void this.send(parts);
  }

  /** Cancel the running turn and drop anything queued behind it. */
  abort(): void {
    this.followUps = [];
    this.controller?.abort(new LoopError("E_ABORTED", "turn aborted"));
  }

  waitForIdle(): Promise<void> {
    if (this._state === "idle") return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }
}
