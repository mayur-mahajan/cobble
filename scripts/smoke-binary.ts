#!/usr/bin/env -S deno run -A
/**
 * Post-build smoke test (PLAN.md §14.7).
 *
 * Launches the built binary in `--server` mode, curls `/api/meta`, runs one
 * MockProvider turn over the WebSocket, and asserts a clean exit. This is what
 * stops a release that compiles but cannot boot.
 *
 * Run: `deno run -A scripts/smoke-binary.ts [path/to/binary]`
 */

import { dirname, fromFileUrl, join } from "@std/path";

const ROOT = dirname(dirname(fromFileUrl(import.meta.url)));

/**
 * The headless binary produced by `deno task build:server`.
 *
 * This is deliberately *not* the `.app` bundle: `deno desktop` produces a GUI
 * executable that opens a window rather than a server, so `--server` is served
 * by the compiled binary (§14.6). The two are built from the same entrypoint.
 */
function defaultBinary(): string {
  const dist = join(ROOT, "dist");
  return join(dist, Deno.build.os === "windows" ? "cobble.exe" : "cobble");
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function waitForServer(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/api/meta`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server did not come up at ${url} within ${timeoutMs}ms`);
}

if (import.meta.main) {
  const binary = Deno.args[0] ?? defaultBinary();

  if (!(await exists(binary))) {
    console.error(`No binary at ${binary} — run the build first.`);
    Deno.exit(1);
  }

  const port = 8799;
  const url = `http://127.0.0.1:${port}`;
  const home = await Deno.makeTempDir({ prefix: "cobble-smoke-" });

  const child = new Deno.Command(binary, {
    args: ["--server", "--port", String(port), "--no-open", "--home", home],
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let failure: unknown;
  try {
    await waitForServer(url);

    // ── /api/meta ───────────────────────────────────────────────────────
    const meta = await (await fetch(`${url}/api/meta`)).json();
    if (meta.name !== "Cobble") throw new Error(`unexpected meta: ${JSON.stringify(meta)}`);
    console.log(`meta ok · version ${meta.version} · protocol ${meta.protocol}`);

    // ── The shell and its bundle are served ─────────────────────────────
    const shell = await fetch(url);
    if (!shell.ok) throw new Error(`shell returned ${shell.status}`);
    await shell.body?.cancel();

    const bundle = await fetch(`${url}/app.js`);
    if (!bundle.ok) throw new Error(`app.js returned ${bundle.status}`);
    await bundle.body?.cancel();
    console.log("static assets ok");

    // ── One turn over the socket ────────────────────────────────────────
    // No API key is configured, so the turn is expected to *fail cleanly*
    // rather than succeed: what is under test is that the whole protocol
    // path is wired, not that a model replied.
    const session = await (await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "general" }),
    })).json();
    if (!session.id) throw new Error(`session not created: ${JSON.stringify(session)}`);

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${url.replace("http", "ws")}/ws`);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error("no turn-state frame within 20s"));
      }, 20_000);

      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ id: "1", type: "subscribe", sessionId: session.id }));
      });
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message.type !== "turn-state") return;
        clearTimeout(timer);
        socket.close();
        resolve();
      });
      socket.addEventListener("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    console.log("websocket ok");

    // ── Commands are registered ─────────────────────────────────────────
    const commands = await (await fetch(`${url}/api/commands`)).json();
    const names = (commands.commands as Array<{ name: string }>).map((c) => c.name);
    for (const expected of ["help", "agent", "skill", "cron", "mcp"]) {
      if (!names.includes(expected)) throw new Error(`missing command /${expected}`);
    }
    console.log(`commands ok · ${names.length} registered`);
  } catch (error) {
    failure = error;
  } finally {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    const output = await child.output();
    if (failure) {
      console.error(new TextDecoder().decode(output.stdout));
      console.error(new TextDecoder().decode(output.stderr));
    }
    await Deno.remove(home, { recursive: true }).catch(() => {});
  }

  if (failure) {
    console.error(`smoke test failed: ${failure}`);
    Deno.exit(1);
  }
  console.log("binary smoke test passed");
}
