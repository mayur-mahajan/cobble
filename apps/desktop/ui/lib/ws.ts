/**
 * WebSocket client (PLAN.md §11.3).
 *
 * Auto-reconnects with backoff, resubscribes on reconnect, and queues outbound
 * frames while disconnected. Because the durable plane is replayed on
 * subscribe, a dropped socket costs nothing but a moment.
 */

import type { ClientMsg, ServerMsg, WsStatus } from "./types.ts";

/**
 * A frame without its id. Conditional types distribute over unions, which a
 * bare `Omit<ClientMsg, "id">` does not — that would collapse the union to the
 * keys they all share.
 */
type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : T;
export type OutboundMsg = WithoutId<ClientMsg>;

const BACKOFF_MS = [250, 500, 1000, 2000, 4000, 8000];
const PING_INTERVAL_MS = 20_000;

export interface WsClientOptions {
  url?: string;
  onMessage: (message: ServerMsg) => void;
  onStatus: (status: WsStatus) => void;
}

let frameSeq = 0;
const nextId = () => `f${++frameSeq}`;

export class WsClient {
  private socket: WebSocket | undefined;
  private readonly url: string;
  private readonly options: WsClientOptions;
  private readonly outbox: ClientMsg[] = [];
  /** Resubscribed automatically after a reconnect. */
  private readonly subscriptions = new Set<string>();
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(options: WsClientOptions) {
    this.options = options;
    this.url = options.url ??
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
  }

  connect(): void {
    if (this.stopped) return;
    this.options.onStatus("connecting");

    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.addEventListener("open", () => {
      this.attempt = 0;
      this.options.onStatus("open");

      // Resubscribe first, so replayed records arrive before anything queued.
      for (const sessionId of this.subscriptions) {
        this.raw({ id: nextId(), type: "subscribe", sessionId });
      }
      while (this.outbox.length > 0) this.raw(this.outbox.shift()!);

      this.pingTimer = setInterval(
        () => this.raw({ id: nextId(), type: "ping" }),
        PING_INTERVAL_MS,
      );
    });

    socket.addEventListener("message", (event) => {
      try {
        this.options.onMessage(JSON.parse(String(event.data)) as ServerMsg);
      } catch {
        // A malformed frame is the server's problem; do not kill the socket.
      }
    });

    const drop = () => {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.options.onStatus("closed");
      this.scheduleReconnect();
    };
    socket.addEventListener("close", drop);
    socket.addEventListener("error", drop);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = BACKOFF_MS[Math.min(this.attempt++, BACKOFF_MS.length - 1)]!;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private raw(message: ClientMsg): void {
    this.socket?.send(JSON.stringify(message));
  }

  /** Send, or queue until the socket is back. */
  send(message: OutboundMsg): void {
    const framed = { ...message, id: nextId() } as ClientMsg;
    if (this.socket?.readyState === WebSocket.OPEN) this.raw(framed);
    else this.outbox.push(framed);
  }

  subscribe(sessionId: string): void {
    if (this.subscriptions.has(sessionId)) return;
    this.subscriptions.add(sessionId);
    this.send({ type: "subscribe", sessionId });
  }

  unsubscribe(sessionId: string): void {
    if (!this.subscriptions.delete(sessionId)) return;
    this.send({ type: "unsubscribe", sessionId });
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.socket?.close();
    this.socket = undefined;
  }
}
