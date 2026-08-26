/**
 * HTTP server (PLAN.md §11.1).
 *
 * Serves the UI bundle, the REST API, and the `/ws` upgrade. The same handler
 * backs both the desktop webview and `--server` mode, which is what keeps the
 * browser path honest as an e2e target (§1.3).
 */

import { contentType } from "@std/media-types";
import { extname, fromFileUrl, join, normalize } from "@std/path";
import type { Context, Disposer } from "@cobble/kernel";
import { handleApi } from "./api.ts";
import { WsBridge } from "./ws.ts";

export interface ServerOptions {
  ctx: Context;
  version: string;
  desktop: boolean;
  /** Directory holding `app.js`; defaults to `apps/desktop/static`. */
  staticDir?: string;
  /** Directory holding `index.html` and theme assets. */
  uiDir?: string;
}

export interface ServerHandle {
  handler: (request: Request) => Promise<Response>;
  bridge: WsBridge;
  dispose: Disposer;
}

const INDEX_FALLBACK = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Cobble</title></head>
  <body style="font:500 13px system-ui;padding:2rem">
    <h1 style="font-size:15px">Cobble</h1>
    <p>The UI bundle has not been built yet. Run <code>deno task bundle:ui</code>.</p>
  </body>
</html>
`;

export function createServer(options: ServerOptions): ServerHandle {
  const uiDir = options.uiDir ?? fromFileUrl(new URL("../../ui", import.meta.url));
  const staticDir = options.staticDir ?? fromFileUrl(new URL("../../static", import.meta.url));
  const bridge = new WsBridge(options.ctx);
  const socketDisposers = new Set<Disposer>();

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    // ── WebSocket ─────────────────────────────────────────────────────────
    if (url.pathname === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected a websocket upgrade", { status: 426 });
      }
      const { socket, response } = Deno.upgradeWebSocket(request);
      const detach = bridge.attach(socket);
      socketDisposers.add(detach);
      socket.addEventListener("close", () => socketDisposers.delete(detach));
      return response;
    }

    // ── REST ──────────────────────────────────────────────────────────────
    if (url.pathname.startsWith("/api")) {
      try {
        const response = await handleApi(request, url, options);
        if (response) return response;
        return new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      } catch (error) {
        options.ctx.logger.error("api error", error);
        return new Response(
          JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
    }

    // ── Static files ──────────────────────────────────────────────────────
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 });
    }

    const asset = await readAsset(url.pathname, uiDir, staticDir);
    if (asset) {
      // The `dom` and `deno.ns` libs disagree on Uint8Array's buffer type
      // parameter; the value is a perfectly good BodyInit either way.
      return new Response(asset.body as unknown as BodyInit, {
        headers: {
          "content-type": asset.contentType,
          // The bundle is rebuilt in place during development.
          "cache-control": asset.immutable ? "public, max-age=31536000" : "no-cache",
        },
      });
    }

    // Single-page app: unknown paths render the shell.
    const index = await readFile(join(uiDir, "index.html"));
    return new Response((index ?? INDEX_FALLBACK) as unknown as BodyInit, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    });
  };

  return {
    handler,
    bridge,
    dispose: () => {
      for (const detach of socketDisposers) detach();
      socketDisposers.clear();
      void bridge.dispose();
    },
  };
}

interface Asset {
  body: Uint8Array;
  contentType: string;
  immutable: boolean;
}

async function readAsset(
  pathname: string,
  uiDir: string,
  staticDir: string,
): Promise<Asset | undefined> {
  // Reject traversal before touching the filesystem.
  const relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, "");
  if (relative === "" || relative.split(/[/\\]/).includes("..")) return undefined;

  // The bundle lives in static/; everything else (index.html, theme, fonts) in ui/.
  for (const [dir, immutable] of [[staticDir, false], [uiDir, false]] as const) {
    const body = await readFile(join(dir, relative));
    if (!body) continue;
    return {
      body,
      contentType: contentType(extname(relative)) ?? "application/octet-stream",
      immutable,
    };
  }
  return undefined;
}

async function readFile(path: string): Promise<Uint8Array | undefined> {
  try {
    const stat = await Deno.stat(path);
    if (!stat.isFile) return undefined;
    return await Deno.readFile(path);
  } catch {
    return undefined;
  }
}
