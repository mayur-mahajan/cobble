/**
 * Cobble desktop entrypoint (PLAN.md §11.1).
 *
 * The same binary is the desktop app and the headless server:
 *
 *   deno task dev            # `deno desktop` — opens a window
 *   deno task dev:server     # localhost + browser, the e2e target
 *
 * Both boot the identical plugin bundle; only the delivery differs.
 */

import { Context } from "@cobble/kernel";
import { applyBundle, baseBundle, type BundleConfig, desktopBundle } from "./src/bundles.ts";
import { createServer } from "./src/server/http.ts";
import { claimInstance, hasDesktop, installAppMenu, installTray } from "./src/desktop.ts";

export const VERSION = "0.1.0";

export interface BootOptions {
  /** Override `COBBLE_HOME` (tests, and `--home`). */
  home?: string;
  port?: number;
  hostname?: string;
  /** Running inside `deno desktop` rather than a browser. */
  desktop?: boolean;
  /** Print the URL and open a browser. */
  announce?: boolean;
  /** Per-plugin config, keyed by plugin name — how tests inject a mock LLM. */
  plugins?: BundleConfig;
  /** Include the OS integration plugins. Defaults to the desktop detection. */
  withDesktopBundle?: boolean;
}

export interface BootResult {
  ctx: Context;
  server: Deno.HttpServer;
  url: string;
  shutdown: () => Promise<void>;
}

export async function boot(options: BootOptions = {}): Promise<BootResult> {
  const ctx = Context.create();

  // Surface plugin failures rather than letting them vanish into the void.
  ctx.on("internal/error", (error, fiber) => {
    ctx.logger.error(`plugin error${fiber ? ` in "${fiber.name}"` : ""}`, error);
  });

  const bundle = (options.withDesktopBundle ?? hasDesktop()) ? desktopBundle : baseBundle;
  applyBundle(ctx, bundle, {
    ...(options.home ? { paths: { home: options.home } } : {}),
    ...options.plugins,
  });
  await ctx.settle();
  try {
    assertBooted(ctx);
  } catch (error) {
    // Whatever did come up is still running — a KV handle, file watchers. Leave
    // the realm stopped rather than half-alive, or the caller cannot even clean
    // up the home directory it just booted against.
    // Never let a teardown problem mask why the boot actually failed.
    await ctx.stop().catch(() => {});
    throw error;
  }

  const desktop = options.desktop ?? hasDesktop();
  const { handler, dispose } = createServer({ ctx, version: VERSION, desktop });

  let resolveUrl: (url: string) => void;
  const urlReady = new Promise<string>((resolve) => {
    resolveUrl = resolve;
  });

  const server = Deno.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    onListen: ({ hostname, port }) => {
      const url = `http://${hostname}:${port}`;
      resolveUrl(url);
      if (options.announce !== false) console.log(`Cobble listening on ${url}`);
    },
  }, handler);

  const url = await urlReady;

  const shutdown = async () => {
    dispose();
    await server.shutdown().catch(() => {});
    await ctx.stop();
  };

  return { ctx, server, url, shutdown };
}

/**
 * A plugin that fails leaves its services unprovided, and everything injecting
 * them stays pending. Report *why* here rather than letting the first missing
 * service surface later as an unhelpful TypeError.
 */
function assertBooted(ctx: Context): void {
  const required = ["settings", "credentials", "sessions", "llm", "tools", "commands", "agents"];
  const missing = required.filter((name) => ctx.get(name as never) === undefined);
  if (missing.length === 0) return;

  const failures = ctx.registry.list()
    .filter((fiber) => fiber.state === "failed")
    .map((fiber) =>
      `  ${fiber.name}: ${fiber.error instanceof Error ? fiber.error.message : String(fiber.error)}`
    );

  throw new Error(
    [
      `Cobble could not start — ${missing.join(", ")} unavailable.`,
      ...(failures.length > 0 ? failures : ["  (no plugin reported an error)"]),
    ].join("\n"),
  );
}

/** Open the user's browser at `url` (`--server` mode convenience). */
async function openBrowser(url: string): Promise<void> {
  const command = Deno.build.os === "darwin"
    ? { cmd: "open", args: [url] }
    : Deno.build.os === "windows"
    ? { cmd: "cmd", args: ["/c", "start", "", url] }
    : { cmd: "xdg-open", args: [url] };
  try {
    await new Deno.Command(command.cmd, { args: command.args, stdout: "null", stderr: "null" })
      .output();
  } catch {
    // No browser available; the URL was printed either way.
  }
}

if (import.meta.main) {
  const args = Deno.args;
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    if (index >= 0 && args[index + 1] && !args[index + 1]!.startsWith("--")) {
      return args[index + 1];
    }
    const inline = args.find((a) => a.startsWith(`--${name}=`));
    return inline?.slice(name.length + 3);
  };

  const serverMode = args.includes("--server");
  const noOpen = args.includes("--no-open");
  const portArg = flag("port");

  const { ctx, url, shutdown } = await boot({
    home: flag("home"),
    port: portArg ? Number(portArg) : serverMode ? 8790 : 0,
    desktop: !serverMode && hasDesktop(),
  });

  // Single-instance guard: a second launch focuses the first and exits (§13.4).
  const lock = await claimInstance(ctx.kv, url);
  if (lock.existing) {
    console.log(`Cobble is already running at ${lock.existing}`);
    await fetch(`${lock.existing}/api/meta`).catch(() => {});
    if (!serverMode) await openBrowser(lock.existing);
    await shutdown();
    Deno.exit(0);
  }

  const stop = async () => {
    await lock.release();
    await shutdown();
    Deno.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    try {
      Deno.addSignalListener(signal, () => void stop());
    } catch {
      // SIGTERM is unavailable on Windows.
    }
  }

  if (!serverMode && hasDesktop()) {
    // deno-lint-ignore no-explicit-any
    const BrowserWindow = (Deno as any).BrowserWindow;
    const window = new BrowserWindow({
      title: "Cobble",
      width: 1200,
      height: 800,
      minWidth: 800,
      minHeight: 560,
      url,
    });

    installAppMenu({ quit: () => void stop() });
    installTray({
      open: () => window.focus?.(),
      newSession: () => window.focus?.(),
      togglePaused: () => ctx.cron.setPaused(!ctx.cron.isPaused()),
      isPaused: () => ctx.cron.isPaused(),
      quit: () => void stop(),
    }, new URL("./icons/icon.png", import.meta.url).pathname);
  } else if (!noOpen) {
    await openBrowser(url);
  }
}
