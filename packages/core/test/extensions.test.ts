/** Extension loading, hot reload, and authoring tools (PLAN.md §8.4). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin } from "@cobble/ai";
import { MockProvider } from "@cobble/ai/testing";
import { loopPlugin } from "@cobble/loop";
import type { ToolContext, ToolResult } from "@cobble/loop";
import {
  ALLOWED_IMPORTS,
  commandsPlugin,
  credentialsPlugin,
  extensionImports,
  extensionsPlugin,
  isAllowedImport,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
  validateExtensionCode,
} from "../mod.ts";

interface Harness {
  ctx: Context;
  home: string;
  extDir: string;
  cleanup: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const home = await Deno.makeTempDir({ prefix: "cobble-ext-" });
  const ctx = Context.create();

  ctx.plugin(pathsPlugin, { home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider: new MockProvider() }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(commandsPlugin);
  // The watcher would race the explicit scan()s these tests perform.
  ctx.plugin(extensionsPlugin, { watch: false });
  await ctx.settle();

  return {
    ctx,
    home,
    extDir: join(home, "extensions"),
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

/** Write an extension directory by hand, the way a user would. */
async function writeExtension(
  dir: string,
  name: string,
  code: string,
  manifest: Record<string, unknown> = {},
): Promise<void> {
  const target = join(dir, name);
  await Deno.mkdir(target, { recursive: true });
  await Deno.writeTextFile(join(target, "main.ts"), code);
  await Deno.writeTextFile(
    join(target, "manifest.json"),
    JSON.stringify({ name, version: "0.1.0", entry: "main.ts", enabled: true, ...manifest }),
  );
}

const toolExtension = (reply: string) => `
import { z } from "zod";
export default {
  name: "fixture",
  inject: ["tools"],
  apply: (ctx) => {
    ctx.effect(() => ctx.tools.register({
      name: "fixture_tool",
      description: "A fixture tool",
      parameters: z.object({}),
      readOnly: true,
      execute: () => Promise.resolve({ content: [{ type: "text", text: ${
  JSON.stringify(reply)
} }] }),
    }), "tool fixture_tool");
  },
};
`;

async function callTool(ctx: Context, name: string): Promise<ToolResult> {
  const tool = ctx.tools.get(name);
  assert(tool, `expected tool ${name} to be registered`);
  const tctx: ToolContext = {
    toolCallId: "t1",
    turnId: "turn-1",
    signal: new AbortController().signal,
    cwd: "/tmp",
    ctx,
    onProgress: () => {},
    ask: () => Promise.reject(new Error("no ask")),
  };
  return await tool.execute({} as never, tctx);
}

// ── Loading ───────────────────────────────────────────────────────────────────

Deno.test("an extension's tool is registered on scan", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "fixture", toolExtension("hello from the extension"));
    await h.ctx.extensions.scan();

    assertEquals(h.ctx.extensions.get("fixture")?.status, "active");
    assertEquals(h.ctx.extensions.get("fixture")?.registered?.tools, ["fixture_tool"]);

    const result = await callTool(h.ctx, "fixture_tool");
    assertEquals((result.content[0] as { text: string }).text, "hello from the extension");
  } finally {
    await h.cleanup();
  }
});

Deno.test("hot reload swaps the behaviour", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "fixture", toolExtension("first"));
    await h.ctx.extensions.scan();
    assertEquals((await callTool(h.ctx, "fixture_tool")).content[0], {
      type: "text",
      text: "first",
    });

    // Rewrite and reload; the cache-buster must defeat the module cache. The
    // two bodies are the same length and are written back to back, so this only
    // passes if the buster keys on content rather than on mtime or size.
    await Deno.writeTextFile(
      join(h.extDir, "fixture", "main.ts"),
      toolExtension("second"),
    );
    await h.ctx.extensions.reload("fixture");

    assertEquals((await callTool(h.ctx, "fixture_tool")).content[0], {
      type: "text",
      text: "second",
    });
  } finally {
    await h.cleanup();
  }
});

Deno.test("disabling an extension removes its tool; enabling restores it", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "fixture", toolExtension("x"));
    await h.ctx.extensions.scan();
    assert(h.ctx.tools.get("fixture_tool"));

    await h.ctx.extensions.disable("fixture");
    assertEquals(h.ctx.tools.get("fixture_tool"), undefined);
    assertEquals(h.ctx.extensions.get("fixture")?.status, "disabled");

    await h.ctx.extensions.enable("fixture");
    assert(h.ctx.tools.get("fixture_tool"));
  } finally {
    await h.cleanup();
  }
});

Deno.test("removing an extension deletes it and unregisters its tool", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "fixture", toolExtension("x"));
    await h.ctx.extensions.scan();

    assertEquals(await h.ctx.extensions.remove("fixture"), true);
    assertEquals(h.ctx.tools.get("fixture_tool"), undefined);
    assertEquals(h.ctx.extensions.get("fixture"), undefined);
  } finally {
    await h.cleanup();
  }
});

// ── Failure modes ─────────────────────────────────────────────────────────────

Deno.test("a broken extension fails inert and never crashes the app", async () => {
  const h = await harness();
  try {
    const errors: string[] = [];
    h.ctx.on("extension/error", (_name, error) => errors.push(error));

    await writeExtension(
      h.extDir,
      "broken",
      `export default { apply: () => { throw new Error("bad wiring"); } };`,
    );
    await writeExtension(h.extDir, "healthy", toolExtension("still here"));
    await h.ctx.extensions.scan();

    assertEquals(h.ctx.extensions.get("broken")?.status, "failed");
    assertStringIncludes(h.ctx.extensions.get("broken")?.error ?? "", "bad wiring");
    assert(errors.length >= 1);

    // The sibling is unaffected — that is the whole point of per-fiber failure.
    assertEquals(h.ctx.extensions.get("healthy")?.status, "active");
    assert(h.ctx.tools.get("fixture_tool"));
  } finally {
    await h.cleanup();
  }
});

Deno.test("an extension with no default export is rejected", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "empty", `export const nothing = 1;`);
    await h.ctx.extensions.scan();
    assertEquals(h.ctx.extensions.get("empty")?.status, "failed");
    assertStringIncludes(h.ctx.extensions.get("empty")?.error ?? "", "default export");
  } finally {
    await h.cleanup();
  }
});

Deno.test("a manifest whose name disagrees with its directory is rejected", async () => {
  const h = await harness();
  try {
    await writeExtension(h.extDir, "actual", toolExtension("x"), { name: "claimed" });
    await h.ctx.extensions.scan();
    assertEquals(h.ctx.extensions.get("actual")?.status, "failed");
    assertStringIncludes(h.ctx.extensions.get("actual")?.error ?? "", "does not match");
  } finally {
    await h.cleanup();
  }
});

Deno.test("validateExtensionCode catches a missing default export and syntax errors", async () => {
  assertStringIncludes(
    (await validateExtensionCode("export const a = 1;")) ?? "",
    "export default",
  );
  assert(await validateExtensionCode("export default {{{"), "a syntax error must be reported");
  assertEquals(await validateExtensionCode("export default { apply: () => {} };"), undefined);
});

// ── The bundled-import rule (imports.ts) ──────────────────────────────────────
//
// These run from source, where every specifier below resolves happily off the
// network. That is exactly the divergence under test: the rule has to be the
// same here as it is inside the compiled binary, which cannot download
// anything. `deno task smoke` checks the other half — that everything on the
// allowlist really is in the binary.

Deno.test("extensionImports finds specifiers without mistaking object literals for them", () => {
  const code = `
import { z } from "zod";
import type { Context } from "@cobble/kernel";
import {
  defineTool,
  registerTool,
} from "@cobble/loop";
import "./side-effect.ts";
export { helper } from "./helper.ts";
const late = await import("@std/yaml");
export default { name: "x", from: "not an import", apply: () => {} };
`;
  assertEquals(extensionImports(code).sort(), [
    "./helper.ts",
    "./side-effect.ts",
    "@cobble/kernel",
    "@cobble/loop",
    "@std/yaml",
    "zod",
  ]);
});

Deno.test("isAllowedImport allows the bundled set, relative paths, and node builtins", () => {
  for (const specifier of [...ALLOWED_IMPORTS, "./helper.ts", "../shared/x.ts", "node:crypto"]) {
    assert(isAllowedImport(specifier), `${specifier} should be allowed`);
  }
  for (const specifier of ["@std/async", "@std/path/join", "npm:lodash-es@^4", "react"]) {
    assert(!isAllowedImport(specifier), `${specifier} should be rejected`);
  }
});

Deno.test("an unbundled import is rejected before the extension is written", async () => {
  // Works in dev off the network, fails in a release binary — the case the
  // check exists for.
  const message = await validateExtensionCode(
    `import { delay } from "@std/async";\nexport default { apply: () => {} };`,
  );
  assertStringIncludes(message ?? "", "@std/async");
  assertStringIncludes(message ?? "", "single binary");
});

Deno.test("a rejected import names the bundled specifier to use instead", async () => {
  assertStringIncludes(
    (await validateExtensionCode(
      `import { z } from "npm:zod@^4";\nexport default { apply: () => {} };`,
    )) ?? "",
    'import "zod" instead',
  );
  assertStringIncludes(
    (await validateExtensionCode(
      `import { join } from "@std/path/join";\nexport default { apply: () => {} };`,
    )) ?? "",
    'import "@std/path" instead',
  );
});

Deno.test("an extension importing only bundled modules passes", async () => {
  assertEquals(
    await validateExtensionCode(`
import { z } from "zod";
import { defineTool } from "@cobble/loop";
import { join } from "@std/path";
import { randomUUID } from "node:crypto";
export default { name: "ok", apply: () => { void z; void defineTool; void join; void randomUUID; } };
`),
    undefined,
  );
});

// ── Authoring tools (the self-extension seam) ─────────────────────────────────

Deno.test("the agent can author an extension, and it registers immediately", async () => {
  const h = await harness();
  try {
    h.ctx.permissions.setAutoAnswer(() => "allow-once");

    const create = h.ctx.tools.get("extension_create");
    assert(create);
    const tctx: ToolContext = {
      toolCallId: "t1",
      turnId: "turn-1",
      signal: new AbortController().signal,
      cwd: "/tmp",
      sessionId: "",
      ctx: h.ctx,
      onProgress: () => {},
      ask: () => Promise.reject(new Error("no ask")),
    };

    const result = await create.execute(
      {
        name: "authored",
        description: "Adds a greeting tool",
        code: toolExtension("authored reply"),
      } as never,
      tctx,
    );

    assertEquals(result.isError, undefined);
    assertStringIncludes((result.content[0] as { text: string }).text, "fixture_tool");

    // The tool is live in the same process, without a restart.
    assertEquals((await callTool(h.ctx, "fixture_tool")).content[0], {
      type: "text",
      text: "authored reply",
    });

    // And it is on disk, so it survives a restart too.
    const manifest = JSON.parse(
      await Deno.readTextFile(join(h.extDir, "authored", "manifest.json")),
    );
    assertEquals(manifest.name, "authored");
    assertEquals(manifest.enabled, true);
  } finally {
    await h.cleanup();
  }
});

Deno.test("a denied extension_create writes nothing", async () => {
  const h = await harness();
  try {
    h.ctx.permissions.setAutoAnswer(() => "deny");
    const create = h.ctx.tools.get("extension_create")!;
    const result = await create.execute(
      { name: "rejected", description: "no", code: toolExtension("x") } as never,
      {
        toolCallId: "t1",
        turnId: "turn-1",
        signal: new AbortController().signal,
        cwd: "/tmp",
        sessionId: "",
        ctx: h.ctx,
        onProgress: () => {},
        ask: () => Promise.reject(new Error("no ask")),
      },
    );

    assertEquals(result.isError, true);
    assertStringIncludes((result.content[0] as { text: string }).text, "Declined");
    let exists = true;
    try {
      await Deno.stat(join(h.extDir, "rejected"));
    } catch {
      exists = false;
    }
    assertEquals(exists, false);
  } finally {
    await h.cleanup();
  }
});

Deno.test("/extension list and new work end to end", async () => {
  const h = await harness();
  try {
    const created = await h.ctx.commands.execute("/extension new demo", "s1");
    assert(created.kind === "message");
    assertStringIncludes(created.text, "active");

    const listed = await h.ctx.commands.execute("/extension list", "s1");
    assert(listed.kind === "message");
    assertStringIncludes(listed.text, "demo");

    // The scaffold registers a tool named after the extension.
    assert(h.ctx.tools.get("demo"));

    const disabled = await h.ctx.commands.execute("/extension disable demo", "s1");
    assert(disabled.kind === "message");
    assertEquals(h.ctx.tools.get("demo"), undefined);
  } finally {
    await h.cleanup();
  }
});
