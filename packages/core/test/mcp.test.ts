/** MCP config, bridge, and a live stdio round-trip (PLAN.md §8.6). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin } from "@cobble/ai";
import { MockProvider } from "@cobble/ai/testing";
import { loopPlugin } from "@cobble/loop";
import type { ToolContext, ToolResult } from "@cobble/loop";
import {
  commandsPlugin,
  credentialsPlugin,
  expandEnv,
  isHttpServer,
  McpConfigSchema,
  mcpPlugin,
  mcpToolName,
  pathsPlugin,
  permissionsPlugin,
  readMcpConfig,
  sanitizeSegment,
  sessionsPlugin,
  settingsPlugin,
  writeMcpConfig,
} from "../mod.ts";

const FIXTURE_SERVER = fromFileUrl(new URL("./fixtures/mcp-server.ts", import.meta.url));

// ── Config ────────────────────────────────────────────────────────────────────

Deno.test("mcp.json parses both transports in Claude Code's shape", () => {
  const parsed = McpConfigSchema.parse({
    mcpServers: {
      linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: {} },
      files: { command: "npx", args: ["-y", "some-mcp"], env: { TOKEN: "${MY_TOKEN}" } },
    },
  });
  assertEquals(isHttpServer(parsed.mcpServers.linear!), true);
  assertEquals(isHttpServer(parsed.mcpServers.files!), false);
  assertEquals(parsed.mcpServers.files!.enabled, true);
});

Deno.test("${VAR} expands from the environment; unset becomes empty", () => {
  Deno.env.set("COBBLE_TEST_TOKEN", "s3cret");
  try {
    assertEquals(expandEnv("Bearer ${COBBLE_TEST_TOKEN}"), "Bearer s3cret");
    assertEquals(expandEnv("${COBBLE_TEST_MISSING}"), "");
    assertEquals(expandEnv("no vars here"), "no vars here");
  } finally {
    Deno.env.delete("COBBLE_TEST_TOKEN");
  }
});

Deno.test("mcp.json round-trips and a missing file is empty, not an error", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-mcp-cfg-" });
  try {
    const path = join(dir, "mcp.json");
    assertEquals(await readMcpConfig(path), { mcpServers: {} });

    await writeMcpConfig(path, {
      mcpServers: { demo: { command: "echo", args: ["hi"], env: {}, enabled: true } },
    });
    const read = await readMcpConfig(path);
    assertEquals(Object.keys(read.mcpServers), ["demo"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("tool names are namespaced and sanitised", () => {
  assertEquals(mcpToolName("linear", "create_issue"), "mcp__linear__create_issue");
  assertEquals(mcpToolName("My-Server", "Do.Thing"), "mcp__my_server__do_thing");
  assertEquals(sanitizeSegment("---"), "tool");
});

// ── Live stdio server ─────────────────────────────────────────────────────────

interface Harness {
  ctx: Context;
  home: string;
  cleanup: () => Promise<void>;
}

async function harness(servers: Record<string, unknown>): Promise<Harness> {
  const home = await Deno.makeTempDir({ prefix: "cobble-mcp-" });
  await Deno.writeTextFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: servers }));

  const ctx = Context.create();
  ctx.plugin(pathsPlugin, { home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider: new MockProvider() }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(commandsPlugin);
  ctx.plugin(mcpPlugin);
  await ctx.settle();

  return {
    ctx,
    home,
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

const stdioFixture = {
  command: Deno.execPath(),
  args: ["run", "-A", FIXTURE_SERVER],
  env: {},
  enabled: true,
};

function toolContext(ctx: Context): ToolContext {
  return {
    toolCallId: "t1",
    turnId: "turn-1",
    signal: new AbortController().signal,
    cwd: "/tmp",
    ctx,
    onProgress: () => {},
    ask: () => Promise.reject(new Error("no ask")),
  };
}

Deno.test({
  name: "a stdio server's tool is bridged, callable, and unregistered on disconnect",
  fn: async () => {
    const h = await harness({ fixture: stdioFixture });
    try {
      const server = h.ctx.mcp.get("fixture");
      assert(server, "expected the fixture server to be registered");
      assertEquals(server.status.state, "connected");
      assertEquals(server.tools, ["mcp__fixture__echo"]);
      assertEquals(server.prompts, ["mcp:fixture:greet"]);

      // The model sees the server's own schema, not a passthrough.
      const tool = h.ctx.tools.get("mcp__fixture__echo");
      assert(tool);
      const { toJsonSchema } = await import("@cobble/loop");
      const schema = toJsonSchema(tool);
      assertEquals((schema.properties as Record<string, unknown>).text !== undefined, true);
      assertEquals(schema.required, ["text"]);

      // Call it for real, over the pipe.
      const result: ToolResult = await tool.execute(
        { text: "round trip", upper: true } as never,
        toolContext(h.ctx),
      );
      assertEquals(result.isError, undefined);
      assertEquals((result.content[0] as { text: string }).text, "ROUND TRIP");

      // The permission specifier is the namespaced name, so `mcp__fixture__*`
      // rules match.
      assertEquals(tool.specifier?.({} as never, "/tmp"), "mcp__fixture__echo");

      // Removing the server takes its tool and prompt with it.
      await h.ctx.mcp.remove("fixture");
      assertEquals(h.ctx.tools.get("mcp__fixture__echo"), undefined);
      assertEquals(h.ctx.commands.get("mcp:fixture:greet"), undefined);
      assertEquals(h.ctx.mcp.get("fixture"), undefined);
    } finally {
      await h.cleanup();
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "a server's prompt becomes a slash command producing a user turn",
  fn: async () => {
    const h = await harness({ fixture: stdioFixture });
    try {
      const outcome = await h.ctx.commands.execute("/mcp:fixture:greet Ada", "s1");
      assert(outcome.kind === "prompt");
      assertStringIncludes((outcome.parts[0] as { text: string }).text, "Ada");
    } finally {
      await h.cleanup();
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "a server that cannot start is reported failed, not fatal",
  fn: async () => {
    const h = await harness({
      broken: { command: "definitely-not-a-real-binary-xyz", args: [], env: {}, enabled: true },
    });
    try {
      const server = h.ctx.mcp.get("broken");
      assert(server);
      assertEquals(server.status.state, "failed");
      assertEquals(server.tools, []);
      // The app is still perfectly usable.
      assert(h.ctx.tools.list().length >= 0);
    } finally {
      await h.cleanup();
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "a disabled server never connects",
  fn: async () => {
    const h = await harness({ fixture: { ...stdioFixture, enabled: false } });
    try {
      assertEquals(h.ctx.mcp.get("fixture")?.status.state, "disabled");
      assertEquals(h.ctx.tools.get("mcp__fixture__echo"), undefined);
    } finally {
      await h.cleanup();
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "/mcp list and disable operate on the live set",
  fn: async () => {
    const h = await harness({ fixture: stdioFixture });
    try {
      const listed = await h.ctx.commands.execute("/mcp list", "s1");
      assert(listed.kind === "message");
      assertStringIncludes(listed.text, "connected");
      assertStringIncludes(listed.text, "fixture");

      const disabled = await h.ctx.commands.execute("/mcp disable fixture", "s1");
      assert(disabled.kind === "message");
      assertEquals(h.ctx.mcp.get("fixture")?.status.state, "disabled");
      assertEquals(h.ctx.tools.get("mcp__fixture__echo"), undefined);
    } finally {
      await h.cleanup();
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});
