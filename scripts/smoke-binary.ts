#!/usr/bin/env -S deno run -A
/**
 * Post-build smoke test (PLAN.md §14.7).
 *
 * Launches the built binary in `--server` mode, curls `/api/meta`, runs one
 * MockProvider turn over the WebSocket, loads an extension that imports every
 * specifier on the extension allowlist, and asserts a clean exit. This is what
 * stops a release that compiles but cannot boot.
 *
 * The extension check is the half of the allowlist that only the binary can
 * answer. From source, every specifier resolves off the network whether or not
 * it is bundled; in a compiled binary only what the app itself imports is
 * present. Without this, an entry that drifts out of the module graph would
 * pass every test and break agent-authored extensions in the wild.
 *
 * Run: `deno run -A scripts/smoke-binary.ts [path/to/binary]`
 */

import { dirname, fromFileUrl, join } from "@std/path";
import { ALLOWED_IMPORTS } from "@cobble/core";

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

/**
 * An extension that imports every specifier `extension_create` advertises.
 *
 * It loads only if all of them are in the binary's module graph — which is the
 * assertion. Each import is bound into `loaded` so the transpiler cannot elide
 * it as unused.
 */
function importSurfaceExtension(): string {
  const imports = ALLOWED_IMPORTS.map((specifier, i) => `import * as m${i} from "${specifier}";`);
  const bindings = ALLOWED_IMPORTS.map((_, i) => `m${i}`);

  return `${imports.join("\n")}
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { helper } from "./helper.ts";

const loaded: unknown[] = [${bindings.join(", ")}, randomUUID, helper];

export default {
  name: "import-surface",
  inject: ["tools"],
  apply: (ctx) => {
    const missing = loaded.findIndex((m) => m === undefined);
    if (missing !== -1) throw new Error(\`import #\${missing} resolved to undefined\`);
    ctx.effect(
      () =>
        ctx.tools.register({
          name: "smoke_import_surface",
          description: "Proves every allowed extension import resolves in the built binary",
          parameters: z.object({}),
          readOnly: true,
          execute: () => Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
        }),
      "tool smoke_import_surface",
    );
  },
};
`;
}

/** Plant the fixture in the temp home so `scan()` picks it up at boot. */
async function writeImportSurfaceExtension(home: string): Promise<void> {
  const dir = join(home, "extensions", "import-surface");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, "helper.ts"), "export const helper = true;\n");
  await Deno.writeTextFile(join(dir, "main.ts"), importSurfaceExtension());
  await Deno.writeTextFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      name: "import-surface",
      version: "0.1.0",
      description: "Every specifier an agent-authored extension may import",
      entry: "main.ts",
      enabled: true,
    }),
  );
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
  await writeImportSurfaceExtension(home);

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

    // ── The extension import allowlist is real ──────────────────────────
    const listed = await (await fetch(`${url}/api/extensions`)).json();
    const surface = (listed.extensions as Array<
      { name: string; status: string; error?: string; registered?: { tools: string[] } }
    >).find((e) => e.name === "import-surface");
    if (!surface) throw new Error("the import-surface extension was not discovered");
    if (surface.status !== "active") {
      throw new Error(
        `an import on the extension allowlist is not in this binary — ${surface.error}. ` +
          `Fix packages/core/src/extensions/imports.ts, or make the app import it.`,
      );
    }
    if (!surface.registered?.tools.includes("smoke_import_surface")) {
      throw new Error("import-surface loaded but registered no tool");
    }
    console.log(`extension imports ok · ${ALLOWED_IMPORTS.length} specifiers resolve`);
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
