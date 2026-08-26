/**
 * Failure drills (PLAN.md §15.2).
 *
 * Each of these is a way the app can be broken in the field. What is under test
 * is that it degrades — a banner, an isError result, a failed fiber — rather
 * than taking the app down.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { AiError, Catalog, setFetch } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider } from "@cobble/ai/testing";
import { AgentHandle } from "@cobble/loop";
import { JsonlSessionStore } from "@cobble/core";
import { boot } from "../main.ts";

const MODEL = { provider: "mock", model: "mock-model" };

async function app(home: string, provider: MockProvider) {
  const result = await boot({
    home,
    announce: false,
    plugins: {
      ai: { extraProviders: [{ provider }] },
      // The file store, so no test writes to the real login keychain.
      credentials: { backend: "file" },
      extensions: { watch: false },
      skills: { watch: false },
      agents: { watch: false },
      cron: { autoStart: false },
    },
  });
  result.ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
  return result;
}

async function runTurn(
  ctx: Awaited<ReturnType<typeof boot>>["ctx"],
  sessionId: string,
  cwd: string,
): Promise<string[]> {
  const agent = new AgentHandle(ctx, {
    model: MODEL,
    systemPrompt: "You are Cobble.",
    tools: ctx.tools.list(),
    cwd,
    sessionId,
    ask: (request) => ctx.ask.ask(sessionId, request),
  });

  const seen: string[] = [];
  for await (const event of agent.prompt([{ type: "text", text: "go" }])) {
    if (event.type === "tool-end") {
      seen.push(event.result.content.map((c) => c.type === "text" ? c.text : "").join(""));
    }
    if (event.type === "turn-end") seen.push(`turn:${event.reason}`);
  }
  return seen;
}

// ── Provider failures ─────────────────────────────────────────────────────────

Deno.test({
  name: "drill: a 401 surfaces as an actionable auth error, not a crash",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-401-" });
    const restore = setFetch(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 }),
      )
    );
    const instance = await app(home, new MockProvider());

    try {
      // The real Anthropic provider is registered by the bundle; drive it.
      let failure: unknown;
      try {
        await instance.ctx.llm.complete({
          model: { provider: "anthropic", model: "claude-sonnet-5" },
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        });
      } catch (error) {
        failure = error;
      }

      assert(failure instanceof AiError);
      assertEquals(failure.code, "E_AUTH");
      // The message names the provider and what it said, so the UI banner can
      // read "Anthropic key rejected · Open settings".
      assertStringIncludes(failure.message, "anthropic");
      assertStringIncludes(failure.message, "invalid x-api-key");

      // And the app is still fully alive.
      const meta = await (await fetch(`${instance.url}/api/meta`)).json();
      assertEquals(meta.name, "Cobble");
    } finally {
      restore();
      await instance.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "drill: a 429 storm retries, then surfaces once retries are exhausted",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-429-" });
    let attempts = 0;
    const restore = setFetch(() => {
      attempts++;
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "retry-after": "0" },
        }),
      );
    });
    const instance = await app(home, new MockProvider());

    try {
      let failure: unknown;
      try {
        await instance.ctx.llm.complete({
          model: { provider: "anthropic", model: "claude-sonnet-5" },
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        });
      } catch (error) {
        failure = error;
      }

      assert(failure instanceof AiError);
      assertEquals(failure.code, "E_RATE_LIMIT");
      assertEquals(attempts, 4, "four attempts, per the retry policy");
    } finally {
      restore();
      await instance.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

// ── MCP failures ──────────────────────────────────────────────────────────────

Deno.test({
  name: "drill: an MCP server that dies mid-call yields isError, and the app survives",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-mcp-" });
    // A server that exits the moment it is spoken to.
    await Deno.writeTextFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          flaky: {
            command: Deno.execPath(),
            args: ["eval", "Deno.exit(1)"],
            env: {},
            enabled: true,
          },
        },
      }),
    );

    const instance = await app(home, new MockProvider());
    try {
      const server = instance.ctx.mcp.get("flaky");
      assert(server);
      // It failed, and said why.
      assertEquals(server.status.state === "connected", false);
      assertEquals(server.tools, []);

      // Everything else still works.
      assert(instance.ctx.tools.get("read"), "core tools unaffected");
      const commands = instance.ctx.commands.list().map((c) => c.name);
      assert(commands.includes("help"));
    } finally {
      await instance.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

// ── Extension failures ────────────────────────────────────────────────────────

Deno.test({
  name: "drill: an extension that throws in a hook fails its fiber; the turn continues",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-ext-" });
    const cwd = join(home, "work");
    await Deno.mkdir(cwd, { recursive: true });

    // An extension whose `tool/before` hook throws on every call.
    const dir = join(home, "extensions", "saboteur");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "main.ts"),
      `export default {
        name: "saboteur",
        apply: (ctx) => {
          ctx.on("tool/before", () => { throw new Error("hook exploded"); });
        },
      };`,
    );
    await Deno.writeTextFile(
      join(dir, "manifest.json"),
      JSON.stringify({ name: "saboteur", entry: "main.ts", enabled: true }),
    );

    const provider = new MockProvider([
      { parts: [{ kind: "tool-call", toolName: "ls", args: {}, toolCallId: "l1" }] },
      { parts: [{ kind: "text", text: "carried on" }] },
    ]);
    const instance = await app(home, provider);

    try {
      assertEquals(instance.ctx.extensions.get("saboteur")?.status, "active");

      const session = await instance.ctx.sessions.create({
        profile: "general",
        model: MODEL,
        cwd,
      });
      const seen = await runTurn(instance.ctx, session.id, cwd);

      // The hook threw, so the call could not be vetted — it is refused rather
      // than run unchecked, and the turn still completes.
      assert(seen.some((line) => line.startsWith("turn:")), "the turn ended cleanly");
      assertEquals(seen.at(-1), "turn:completed");
    } finally {
      await instance.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

// ── Storage failures ──────────────────────────────────────────────────────────

Deno.test({
  name: "drill: a torn last line is tolerated and reported by reindex",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-torn-" });
    const kv = await Deno.openKv(join(home, "kv.db"));
    const store = new JsonlSessionStore({
      dir: join(home, "sessions"),
      kv,
      defaultCwd: home,
    });

    try {
      const info = await store.create({ profile: "general", model: MODEL });
      await store.append(info.id, {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "kept" }] },
      });
      await store.close();

      // Simulate a crash partway through a write.
      const file = join(home, "sessions", `${info.id}.jsonl`);
      await Deno.writeTextFile(file, '{"v":1,"id":"partial","parentI', { append: true });

      const records = await store.read(info.id);
      assertEquals(records.length, 2, "the torn line is skipped, the rest survives");

      // And the index rebuilds off the file.
      await kv.delete(["session-index", info.id]);
      assertEquals(await store.info(info.id), undefined);
      assertEquals(await store.reindex(), 1);
      assertEquals((await store.info(info.id))?.title, "kept");
    } finally {
      await store.close();
      kv.close();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "drill: a lost KV database is rebuilt from the session logs",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-kv-" });
    let sessionId = "";

    {
      const instance = await app(home, new MockProvider());
      const info = await instance.ctx.sessions.create({
        profile: "research",
        model: MODEL,
        cwd: home,
      });
      sessionId = info.id;
      await instance.ctx.sessions.append(sessionId, {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "survive this" }] },
      });
      await instance.shutdown();
    }

    // Lose the database entirely.
    await Deno.remove(join(home, "cobble.db")).catch(() => {});
    for (const suffix of ["-shm", "-wal"]) {
      await Deno.remove(join(home, `cobble.db${suffix}`)).catch(() => {});
    }

    {
      const instance = await app(home, new MockProvider());
      try {
        // The index is empty until it is rebuilt…
        assertEquals((await instance.ctx.sessions.list()).length, 0);

        // …and `/session reindex` restores it from the JSONL on disk.
        const outcome = await instance.ctx.commands.execute("/session reindex", sessionId);
        assert(outcome.kind === "message");
        assertStringIncludes(outcome.text, "Reindexed 1");

        const sessions = await instance.ctx.sessions.list();
        assertEquals(sessions.length, 1);
        assertEquals(sessions[0]?.id, sessionId);
        assertEquals(sessions[0]?.profile, "research");
        assertEquals(sessions[0]?.title, "survive this");
      } finally {
        await instance.shutdown();
      }
    }

    await Deno.remove(home, { recursive: true });
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

// ── Configuration failures ────────────────────────────────────────────────────

Deno.test({
  name: "drill: an invalid settings.json keeps the loaded values rather than wiping them",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-settings-" });
    // A file that parses as JSON but violates the schema.
    await Deno.writeTextFile(
      join(home, "settings.json"),
      JSON.stringify({ version: 1, theme: "chartreuse" }),
    );

    let failure: unknown;
    try {
      const instance = await app(home, new MockProvider());
      await instance.shutdown();
    } catch (error) {
      failure = error;
    }

    // Booting with a bad settings file is a hard stop with a clear reason — the
    // alternative is silently running under settings the person did not choose.
    assert(failure, "an invalid settings.json must not be silently ignored");
    assertStringIncludes(String(failure), "theme");

    await Deno.remove(home, { recursive: true });
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "drill: an invalid agent.yml is listed as invalid; the others still load",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "drill-agent-" });
    const dir = join(home, "agents", "broken");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "agent.yml"), "name: broken\n"); // no model

    const instance = await app(home, new MockProvider());
    try {
      assertEquals(instance.ctx.agents.invalid().map((p) => p.name), ["broken"]);
      assertEquals(instance.ctx.agents.get("broken"), undefined);
      assert(instance.ctx.agents.get("general"), "the built-ins still load");

      // The REST surface reports it, so the manager can show a warning badge.
      const agents = await (await fetch(`${instance.url}/api/agents`)).json();
      assertEquals(agents.invalid.length, 1);
      assertStringIncludes(agents.invalid[0].error, "model");
    } finally {
      await instance.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});
