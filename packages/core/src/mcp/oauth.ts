/**
 * OAuth for HTTP MCP servers (PLAN.md §8.6).
 *
 * Opens the system browser, listens on a loopback redirect on a random port,
 * and stores tokens through `ctx.credentials` under `mcp:<server>` — so the
 * keychain backend, when it lands, covers MCP tokens too.
 */

import type { CredentialsService } from "../credentials.ts";

export interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  token_type?: string;
  scope?: string;
}

/** Open a URL in the user's default browser. */
export async function openBrowser(url: string): Promise<boolean> {
  const command = Deno.build.os === "darwin"
    ? { cmd: "open", args: [url] }
    : Deno.build.os === "windows"
    ? { cmd: "cmd", args: ["/c", "start", "", url] }
    : { cmd: "xdg-open", args: [url] };

  try {
    const result = await new Deno.Command(command.cmd, {
      args: command.args,
      stdout: "null",
      stderr: "null",
    }).output();
    return result.success;
  } catch {
    return false;
  }
}

export interface LoopbackResult {
  code?: string;
  state?: string;
  error?: string;
}

/**
 * Serve one loopback redirect and resolve with its query parameters. Resolves
 * with an error rather than throwing if the user abandons the flow.
 */
export function awaitRedirect(
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): { url: string; result: Promise<LoopbackResult>; close: () => void } {
  let resolveResult: (value: LoopbackResult) => void;
  const result = new Promise<LoopbackResult>((resolve) => {
    resolveResult = resolve;
  });

  const controller = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: controller.signal, onListen: () => {} },
    (request) => {
      const url = new URL(request.url);
      resolveResult({
        code: url.searchParams.get("code") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
      });
      return new Response(
        `<!doctype html><meta charset="utf-8"><title>Cobble</title>` +
          `<body style="font:500 13px system-ui;display:grid;place-items:center;height:100vh;margin:0">` +
          `Connected. This tab can be closed.</body>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  );

  const port = (server.addr as Deno.NetAddr).port;
  const close = () => {
    controller.abort();
    void server.finished.catch(() => {});
  };

  const timeout = setTimeout(() => {
    resolveResult({ error: "timed out waiting for the browser redirect" });
    close();
  }, options.timeoutMs ?? 5 * 60_000);

  options.signal?.addEventListener("abort", () => {
    resolveResult({ error: "cancelled" });
    close();
  }, { once: true });

  return {
    url: `http://127.0.0.1:${port}/callback`,
    result: result.finally(() => {
      clearTimeout(timeout);
      close();
    }),
    close,
  };
}

/** PKCE verifier/challenge pair. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64url(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Token store backed by `ctx.credentials`, in the shape the MCP SDK's OAuth
 * provider hook expects.
 */
export class McpTokenStore {
  constructor(
    private readonly credentials: CredentialsService,
    private readonly serverName: string,
  ) {}

  private get key(): string {
    return `mcp:${this.serverName}`;
  }

  async load(): Promise<StoredTokens | undefined> {
    const raw = await this.credentials.get(this.key);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as StoredTokens;
    } catch {
      return undefined;
    }
  }

  async save(tokens: StoredTokens): Promise<void> {
    await this.credentials.set(this.key, JSON.stringify(tokens));
  }

  async clear(): Promise<void> {
    await this.credentials.delete(this.key);
  }

  /** Authorization header for a stored token, if one is present and fresh. */
  async authHeader(): Promise<Record<string, string>> {
    const tokens = await this.load();
    if (!tokens?.access_token) return {};
    if (tokens.expires_at && tokens.expires_at <= Date.now()) return {};
    return { authorization: `${tokens.token_type ?? "Bearer"} ${tokens.access_token}` };
  }
}
