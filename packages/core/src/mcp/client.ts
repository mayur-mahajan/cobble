/**
 * MCP client and connection management (PLAN.md §8.6).
 *
 * One `Client` per configured server, over stdio or streamable HTTP. Connections
 * reconnect with exponential backoff; every registration made on connect is a
 * tracked effect, so a disconnect cleanly unregisters the server's tools.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  PromptListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { expandConfig, isHttpServer, type ServerConfig } from "./config.ts";
import { McpTokenStore } from "./oauth.ts";

export type ServerStatus =
  | { state: "connected"; toolCount: number; promptCount: number }
  | { state: "connecting" }
  | { state: "failed"; reason: string }
  | { state: "disabled" };

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpPrompt {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ConnectionEvents {
  onStatus(name: string, status: ServerStatus): void;
  onTools(name: string, tools: McpTool[]): void;
  onPrompts(name: string, prompts: McpPrompt[]): void;
  log(message: string, error?: unknown): void;
}

const CONNECT_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 5 * 60_000;

/** One managed MCP server connection. */
export class McpConnection {
  readonly name: string;
  private readonly config: ServerConfig;
  private readonly events: ConnectionEvents;
  private readonly tokens: McpTokenStore | undefined;

  private client: Client | undefined;
  private transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
  private status: ServerStatus = { state: "connecting" };
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    name: string,
    config: ServerConfig,
    events: ConnectionEvents,
    tokens?: McpTokenStore,
  ) {
    this.name = name;
    this.config = expandConfig(config);
    this.events = events;
    this.tokens = tokens;
  }

  getStatus(): ServerStatus {
    return this.status;
  }

  private setStatus(status: ServerStatus): void {
    this.status = status;
    this.events.onStatus(this.name, status);
  }

  async connect(): Promise<void> {
    if (this.closed) return;
    if (this.config.enabled === false) {
      this.setStatus({ state: "disabled" });
      return;
    }

    this.setStatus({ state: "connecting" });

    try {
      const client = new Client(
        { name: "cobble", version: "0.1.0" },
        { capabilities: {} },
      );

      const transport = isHttpServer(this.config)
        ? new StreamableHTTPClientTransport(new URL(this.config.url), {
          requestInit: {
            headers: {
              ...this.config.headers,
              ...(this.tokens ? await this.tokens.authHeader() : {}),
            },
          },
        })
        : new StdioClientTransport({
          command: this.config.command,
          args: this.config.args,
          env: { ...this.config.env },
          cwd: this.config.cwd,
          stderr: "pipe",
        });

      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        `${this.name} did not respond within ${CONNECT_TIMEOUT_MS}ms`,
      );

      this.client = client;
      this.transport = transport;
      this.attempts = 0;

      transport.onclose = () => {
        if (this.closed) return;
        this.events.log(`mcp server "${this.name}" disconnected`);
        this.scheduleReconnect();
      };

      const tools = await this.listTools();
      const prompts = await this.listPrompts();
      this.setStatus({ state: "connected", toolCount: tools.length, promptCount: prompts.length });
      this.events.onTools(this.name, tools);
      this.events.onPrompts(this.name, prompts);

      // Re-register when the server says its lists changed.
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        const next = await this.listTools();
        this.events.onTools(this.name, next);
        this.setStatus({
          state: "connected",
          toolCount: next.length,
          promptCount: prompts.length,
        });
      });
      client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
        const next = await this.listPrompts();
        this.events.onPrompts(this.name, next);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.setStatus({ state: "failed", reason });
      this.events.log(`mcp server "${this.name}" failed to connect: ${reason}`);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.attempts++, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  async listTools(): Promise<McpTool[]> {
    if (!this.client) return [];
    try {
      const result = await this.client.listTools();
      return (result.tools ?? []).map((t: McpTool) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
      }));
    } catch {
      return [];
    }
  }

  async listPrompts(): Promise<McpPrompt[]> {
    if (!this.client) return [];
    try {
      const result = await this.client.listPrompts();
      return (result.prompts ?? []).map((p: McpPrompt) => ({
        name: p.name,
        description: p.description,
        arguments: p.arguments as McpPrompt["arguments"],
      }));
    } catch {
      // Prompts are optional; a server without them is not an error.
      return [];
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ content: McpContent[]; isError: boolean }> {
    if (!this.client) throw new Error(`mcp server "${this.name}" is not connected`);
    const result = await this.client.callTool(
      { name: toolName, arguments: args },
      undefined,
      signal ? { signal } : undefined,
    );
    return {
      content: (result.content ?? []) as McpContent[],
      isError: result.isError === true,
    };
  }

  async getPrompt(
    promptName: string,
    args: Record<string, string>,
  ): Promise<string> {
    if (!this.client) throw new Error(`mcp server "${this.name}" is not connected`);
    const result = await this.client.getPrompt({ name: promptName, arguments: args });
    return (result.messages ?? [])
      .map((m: { content?: unknown }) => {
        const content = m.content as { type?: string; text?: string };
        return content.type === "text" ? content.text ?? "" : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    try {
      await this.client?.close();
    } catch {
      // Already gone; killing the transport below is what matters.
    }
    try {
      await this.transport?.close();
    } catch {
      // ignore
    }
    this.client = undefined;
    this.transport = undefined;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
