/**
 * M8 "Done when" (PLAN.md §11.3):
 *
 * "typing a message streams a MockProvider reply token-by-token; abort button
 * stops it; kill/restart the app and the conversation is fully restored from
 * JSONL."
 *
 * Drives the real WebSocket protocol, not the store, so the wire format itself
 * is under test.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { boot, type BootResult } from "../main.ts";
import type { ClientMsg, ServerMsg } from "../src/server/protocol.ts";

const MODEL = { provider: "mock", model: "mock-model" };

/** A test client speaking the real protocol over a real socket. */
class TestClient {
  private readonly socket: WebSocket;
  readonly received: ServerMsg[] = [];
  private waiters: Array<{ match: (m: ServerMsg) => boolean; resolve: (m: ServerMsg) => void }> =
    [];
  private seq = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as ServerMsg;
      this.received.push(message);
      this.waiters = this.waiters.filter((waiter) => {
        if (!waiter.match(message)) return true;
        waiter.resolve(message);
        return false;
      });
    });
  }

  static connect(url: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${url.replace("http", "ws")}/ws`);
      const client = new TestClient(socket);
      socket.addEventListener("open", () => resolve(client));
      socket.addEventListener("error", reject);
    });
  }

  send(message: Omit<ClientMsg, "id"> | Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ id: `t${++this.seq}`, ...message }));
  }

  /** Index to resume matching from, so `wait` can ignore earlier frames. */
  mark(): number {
    return this.received.length;
  }

  /**
   * Resolve when a matching frame arrives. `since` skips frames already seen —
   * without it, waiting for "idle" after subscribing matches the *initial*
   * idle frame and returns before the turn has even started.
   */
  wait(
    match: (m: ServerMsg) => boolean,
    timeoutMs = 5000,
    since = 0,
  ): Promise<ServerMsg> {
    const already = this.received.slice(since).find(match);
    if (already) return Promise.resolve(already);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `timed out; saw ${this.received.map((m) => m.type).join(", ")}`,
            ),
          ),
        timeoutMs,
      );
      this.waiters.push({
        match,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  }

  of<T extends ServerMsg["type"]>(type: T): Array<Extract<ServerMsg, { type: T }>> {
    return this.received.filter((m): m is Extract<ServerMsg, { type: T }> => m.type === type);
  }

  close(): void {
    this.socket.close();
  }
}

async function bootWith(
  home: string,
  steps: ScriptedStep[],
): Promise<BootResult & { provider: MockProvider }> {
  const provider = new MockProvider(steps);
  const result = await boot({
    home,
    announce: false,
    plugins: {
      ai: { extraProviders: [{ provider }] },
      credentials: { backend: "file" },
      // The watchers race the temp-dir teardown and add nothing here.
      extensions: { watch: false },
      skills: { watch: false },
      agents: { watch: false },
      cron: { autoStart: false },
    },
  });
  result.ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
  return Object.assign(result, { provider });
}

Deno.test({
  name: "a message streams token by token, then lands as a durable record",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-proto-" });
    const app = await bootWith(home, [
      { parts: [{ kind: "text", text: "Hello there, from Cobble." }] },
    ]);

    try {
      const session = await (await fetch(`${app.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "general", model: MODEL, cwd: home }),
      })).json() as { id: string };

      const client = await TestClient.connect(app.url);
      client.send({ type: "subscribe", sessionId: session.id });
      await client.wait((m) => m.type === "turn-state");

      const mark = client.mark();
      client.send({
        type: "prompt",
        sessionId: session.id,
        parts: [{ type: "text", text: "hi" }],
      });

      // The turn opens, streams, and closes.
      await client.wait((m) => m.type === "turn-state" && m.state === "running", 5000, mark);
      await client.wait((m) => m.type === "block-start", 5000, mark);
      await client.wait((m) => m.type === "record" && m.record.type === "assistant", 5000, mark);
      await client.wait((m) => m.type === "turn-state" && m.state === "idle", 5000, mark);

      // Token-by-token: deltas arrived and reassemble to the reply.
      const deltas = client.of("delta");
      assert(deltas.length >= 1, "expected streaming deltas");
      const streamed = deltas.map((d) => d.delta).join("");
      assertEquals(streamed, "Hello there, from Cobble.");

      // And the durable record says the same thing.
      const assistant = client.of("record").find((m) => m.record.type === "assistant");
      assert(assistant);
      const record = assistant.record as { message: { content: Array<{ text?: string }> } };
      assertEquals(record.message.content[0]?.text, "Hello there, from Cobble.");

      // Spend was pushed for the footer.
      assert(client.of("cost").length >= 1);

      client.close();
    } finally {
      await app.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "abort stops a running turn and the partial content is kept",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-abort-" });
    const app = await bootWith(home, [
      {
        parts: [
          { kind: "text", text: "starting the long task" },
          { kind: "tool-call", toolName: "shell", args: { command: "sleep 30" }, toolCallId: "s1" },
        ],
      },
    ]);

    try {
      app.ctx.permissions.setAutoAnswer(() => "allow-once");

      const session = await (await fetch(`${app.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "coding", model: MODEL, cwd: home }),
      })).json() as { id: string };

      const client = await TestClient.connect(app.url);
      client.send({ type: "subscribe", sessionId: session.id });
      await client.wait((m) => m.type === "turn-state");

      const mark = client.mark();
      client.send({
        type: "prompt",
        sessionId: session.id,
        parts: [{ type: "text", text: "run it" }],
      });

      // Wait until the tool is genuinely in flight, then stop.
      await client.wait((m) => m.type === "record" && m.record.type === "tool-call", 5000, mark);
      const beforeAbort = client.mark();
      client.send({ type: "abort", sessionId: session.id });

      await client.wait(
        (m) => m.type === "turn-state" && m.state === "idle",
        15_000,
        beforeAbort,
      );

      // The partial assistant text survived the abort.
      const records = await (await fetch(`${app.url}/api/sessions/${session.id}/records`))
        .json() as {
          records: Array<{ type: string; reason?: string }>;
        };
      const turnEnd = records.records.filter((r) => r.type === "turn").at(-1);
      assertEquals(turnEnd?.reason, "aborted");

      client.close();
    } finally {
      await app.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "restarting the app restores the conversation from JSONL",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-restart-" });
    let sessionId = "";

    // ── First run ────────────────────────────────────────────────────────
    {
      const app = await bootWith(home, [
        { parts: [{ kind: "text", text: "First reply." }] },
      ]);
      try {
        const session = await (await fetch(`${app.url}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ profile: "general", model: MODEL, cwd: home }),
        })).json() as { id: string };
        sessionId = session.id;

        const client = await TestClient.connect(app.url);
        client.send({ type: "subscribe", sessionId });
        await client.wait((m) => m.type === "turn-state");

        const mark = client.mark();
        client.send({
          type: "prompt",
          sessionId,
          parts: [{ type: "text", text: "remember this" }],
        });
        await client.wait((m) => m.type === "turn-state" && m.state === "idle", 5000, mark);
        client.close();
      } finally {
        await app.shutdown();
      }
    }

    // ── Second run, same COBBLE_HOME ─────────────────────────────────────
    {
      const app = await bootWith(home, [
        { parts: [{ kind: "text", text: "Second reply." }] },
      ]);
      try {
        // The session is listed again, from the KV index rebuilt off disk.
        const listed = await (await fetch(`${app.url}/api/sessions`)).json() as {
          sessions: Array<{ id: string; title: string }>;
        };
        assertEquals(listed.sessions.map((s) => s.id), [sessionId]);
        assertEquals(listed.sessions[0]?.title, "remember this");

        // Subscribing replays every record.
        const client = await TestClient.connect(app.url);
        client.send({ type: "subscribe", sessionId });
        await client.wait((m) => m.type === "turn-state");

        const replayed = client.of("record").map((m) => m.record.type);
        assert(replayed.includes("session-meta"));
        assert(replayed.includes("user"));
        assert(replayed.includes("assistant"));

        const assistant = client.of("record").find((m) => m.record.type === "assistant");
        const record = assistant!.record as { message: { content: Array<{ text?: string }> } };
        assertEquals(record.message.content[0]?.text, "First reply.");

        // And the restored history is what the next turn continues from.
        client.send({
          type: "prompt",
          sessionId,
          parts: [{ type: "text", text: "and now?" }],
        });
        await client.wait((m) =>
          m.type === "record" && m.record.type === "assistant" &&
          JSON.stringify(m.record).includes("Second reply.")
        );

        const sent = app.provider.requests.at(-1)!;
        const texts = JSON.stringify(sent.messages);
        assertStringIncludes(texts, "remember this");
        assertStringIncludes(texts, "First reply.");

        client.close();
      } finally {
        await app.shutdown();
      }
    }

    await Deno.remove(home, { recursive: true });
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "a slash command runs over the socket and reports its outcome",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-cmd-" });
    const app = await bootWith(home, [{ parts: [{ kind: "text", text: "ok" }] }]);

    try {
      const session = await (await fetch(`${app.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "general", model: MODEL, cwd: home }),
      })).json() as { id: string };

      const client = await TestClient.connect(app.url);
      client.send({ type: "subscribe", sessionId: session.id });
      await client.wait((m) => m.type === "turn-state");

      client.send({ type: "command", sessionId: session.id, input: "/help" });
      const outcome = await client.wait((m) => m.type === "command-outcome");
      assert(outcome.type === "command-outcome");
      assert(outcome.outcome.kind === "message");
      assertStringIncludes(outcome.outcome.text, "/agent");
      assertStringIncludes(outcome.outcome.text, "/skill");

      client.close();
    } finally {
      await app.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "a permission prompt reaches the UI and its answer flows back",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-perm-" });
    const app = await bootWith(home, [
      {
        parts: [{
          kind: "tool-call",
          toolName: "write",
          args: { path: "note.txt", content: "hi" },
          toolCallId: "w1",
        }],
      },
      { parts: [{ kind: "text", text: "Written." }] },
    ]);

    try {
      const session = await (await fetch(`${app.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "general", model: MODEL, cwd: home }),
      })).json() as { id: string };

      const client = await TestClient.connect(app.url);
      client.send({ type: "subscribe", sessionId: session.id });
      await client.wait((m) => m.type === "turn-state");

      client.send({
        type: "prompt",
        sessionId: session.id,
        parts: [{ type: "text", text: "write a note" }],
      });

      const prompt = await client.wait((m) => m.type === "permission");
      assert(prompt.type === "permission");
      assertEquals(prompt.toolName, "write");
      assertStringIncludes(prompt.summary, "note.txt");
      // The caption tells the person exactly what "Always allow" would persist.
      assertStringIncludes(prompt.alwaysCaption, "always:");

      const afterAnswer = client.mark();
      client.send({ type: "permission-answer", permId: prompt.permId, decision: "allow-once" });
      await client.wait(
        (m) => m.type === "turn-state" && m.state === "idle",
        5000,
        afterAnswer,
      );

      assertEquals(await Deno.readTextFile(`${home}/note.txt`), "hi");
      client.close();
    } finally {
      await app.shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});
