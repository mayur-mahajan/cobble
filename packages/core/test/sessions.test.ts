/** Sessions, projection, branching, settings, credentials (PLAN.md §7.1–§7.2). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  createRecorder,
  defaultSettings,
  describeError,
  estimateTokens,
  JsonlSessionStore,
  mergeSettings,
  parseRecordLine,
  project,
  readSettingsFile,
  SettingsSchema,
  writeJsonAtomic,
} from "../mod.ts";
import { createCredentials } from "../src/credentials.ts";
import type { LoopEvent } from "@cobble/loop";
import { AiError, type ChatMessage } from "@cobble/ai";

const MODEL = { provider: "mock", model: "mock-model" };

interface Fixture {
  dir: string;
  store: JsonlSessionStore;
  cleanup: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const dir = await Deno.makeTempDir({ prefix: "cobble-sessions-" });
  const kv = await Deno.openKv(join(dir, "kv.db"));
  const store = new JsonlSessionStore({
    dir: join(dir, "sessions"),
    kv,
    defaultCwd: join(dir, "work"),
  });
  return {
    dir,
    store,
    cleanup: async () => {
      await store.close();
      kv.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

const usage = {
  inputTokens: 10,
  outputTokens: 5,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};
const cost = { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 };

// ── Store ─────────────────────────────────────────────────────────────────────

Deno.test("create writes session-meta and indexes the session", async () => {
  const f = await fixture();
  try {
    const info = await f.store.create({ profile: "coding", model: MODEL });
    assertEquals(info.profile, "coding");
    assertEquals(info.messageCount, 0);

    const records = await f.store.read(info.id);
    assertEquals(records.length, 1);
    assertEquals(records[0]?.type, "session-meta");
    assertEquals(records[0]?.parentId, null);

    const listed = await f.store.list();
    assertEquals(listed.map((s) => s.id), [info.id]);
  } finally {
    await f.cleanup();
  }
});

Deno.test("appends chain by parentId in write order", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    const a = await f.store.append(id, { type: "info", level: "info", text: "one" });
    const b = await f.store.append(id, { type: "info", level: "info", text: "two" });

    assertEquals(b.parentId, a.id);
    assertEquals(await f.store.getTip(id), b.id);
  } finally {
    await f.cleanup();
  }
});

Deno.test("concurrent appends do not interleave or lose records", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    await Promise.all(
      Array.from(
        { length: 25 },
        (_, i) => f.store.append(id, { type: "info", level: "info", text: `n${i}` }),
      ),
    );

    const records = await f.store.read(id);
    assertEquals(records.length, 26);
    // Every record but the root must point at its predecessor.
    for (let i = 1; i < records.length; i++) {
      assertEquals(records[i]!.parentId, records[i - 1]!.id);
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("a torn final line is tolerated", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    await f.store.append(id, { type: "info", level: "info", text: "kept" });
    await f.store.close();

    // Simulate a crash mid-write.
    const file = join(f.dir, "sessions", `${id}.jsonl`);
    await Deno.writeTextFile(file, '{"v":1,"id":"partial","parentI', { append: true });

    const records = await f.store.read(id);
    assertEquals(records.length, 2);
    assertEquals(parseRecordLine('{"v":1,"id":"x"'), undefined);
  } finally {
    await f.cleanup();
  }
});

Deno.test("delete removes the file, the index, and the tip", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    await f.store.delete(id);
    assertEquals(await f.store.info(id), undefined);
    assertEquals(await f.store.getTip(id), undefined);
    assertEquals(await f.store.read(id), []);
  } finally {
    await f.cleanup();
  }
});

Deno.test("reindex rebuilds the index from the JSONL files", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "research", model: MODEL });
    await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "Explain quicksort" }] },
    });
    await f.store.append(id, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Sure." }] },
      usage,
      cost,
      stepId: "s1",
    });

    const rebuilt = await f.store.reindex();
    assertEquals(rebuilt, 1);

    const info = await f.store.info(id);
    assertEquals(info?.profile, "research");
    assertEquals(info?.messageCount, 2);
    assertEquals(info?.cost.total, 0.03);
    assertEquals(info?.title, "Explain quicksort");
  } finally {
    await f.cleanup();
  }
});

// ── Projection ────────────────────────────────────────────────────────────────

Deno.test("projection folds records back into the messages the model saw", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });

    const userMessage: ChatMessage = {
      role: "user",
      content: [{ type: "text", text: "read a.ts" }],
    };
    const assistantMessage: ChatMessage = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } }],
    };
    const finalMessage: ChatMessage = {
      role: "assistant",
      content: [{ type: "text", text: "It exports a." }],
    };

    await f.store.append(id, { type: "user", message: userMessage });
    await f.store.append(id, {
      type: "assistant",
      message: assistantMessage,
      usage,
      cost,
      stepId: "s1",
    });
    await f.store.append(id, {
      type: "tool-call",
      toolCallId: "c1",
      toolName: "read",
      args: { path: "a.ts" },
    });
    await f.store.append(id, {
      type: "tool-result",
      toolCallId: "c1",
      result: { content: [{ type: "text", text: "1\texport const a = 1;" }] },
    });
    await f.store.append(id, {
      type: "assistant",
      message: finalMessage,
      usage,
      cost,
      stepId: "s2",
    });
    await f.store.append(id, { type: "info", level: "info", text: "invisible" });

    const projection = await f.store.project(id);
    assertEquals(projection.messages.map((m) => m.role), ["user", "assistant", "assistant"]);
    assertEquals(projection.totalCost.total, 0.06);
    assertEquals(projection.usage.inputTokens, 20);
    assertEquals(projection.model, MODEL);
    assertEquals(projection.title, "read a.ts");
  } finally {
    await f.cleanup();
  }
});

Deno.test("branching: setTip to an older record makes the new append a sibling", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    const first = await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "first" }] },
    });
    await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "abandoned" }] },
    });

    // Rewind and take a different branch.
    await f.store.setTip(id, first.id);
    await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "second try" }] },
    });

    const projection = await f.store.project(id);
    const texts = projection.messages.map((m) => (m.content[0] as { text: string }).text);
    assertEquals(texts, ["first", "second try"]);
    // Nothing was deleted — the abandoned branch is still on disk.
    assertEquals((await f.store.read(id)).length, 4);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a summary replaces everything up to its boundary and keeps the tail", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    const old1 = await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "ancient" }] },
    });
    const old2 = await f.store.append(id, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "history" }] },
      usage,
      cost,
      stepId: "s1",
    });
    void old1;
    await f.store.append(id, {
      type: "summary",
      text: "We discussed the archive.",
      coversUpTo: old2.id,
      trigger: "auto",
    });
    await f.store.append(id, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "recent" }] },
    });

    const projection = await f.store.project(id);
    const texts = projection.messages.map((m) => (m.content[0] as { text: string }).text);
    assertEquals(texts.length, 2);
    assertStringIncludes(texts[0]!, "<conversation summary>");
    assertStringIncludes(texts[0]!, "We discussed the archive.");
    assertEquals(texts[1], "recent");
    // Spend still reflects everything that was actually sent.
    assertEquals(projection.totalCost.total, 0.03);
  } finally {
    await f.cleanup();
  }
});

Deno.test("ask and permission pairs become Q/A text the model can read back", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "home", model: MODEL });
    await f.store.append(id, {
      type: "ask",
      askId: "a1",
      request: {
        questions: [{ id: "q1", question: "Which folder?", kind: "select", options: [] }],
      },
    });
    await f.store.append(id, {
      type: "ask-answer",
      askId: "a1",
      answer: { answers: { q1: { selected: ["Documents"] } } },
    });
    await f.store.append(id, {
      type: "permission-request",
      permId: "p1",
      toolName: "shell",
      summary: "Run `rm -rf /`",
      args: {},
    });
    await f.store.append(id, { type: "permission-answer", permId: "p1", decision: "deny" });

    const projection = await f.store.project(id);
    const texts = projection.messages.map((m) => (m.content[0] as { text: string }).text);
    assertEquals(texts[0], "Q: Which folder?\nA: Documents");
    assertStringIncludes(texts[1]!, "A: denied");
  } finally {
    await f.cleanup();
  }
});

Deno.test("an allowed permission adds nothing to the transcript", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "home", model: MODEL });
    await f.store.append(id, {
      type: "permission-request",
      permId: "p1",
      toolName: "shell",
      summary: "Run `ls`",
      args: {},
    });
    await f.store.append(id, { type: "permission-answer", permId: "p1", decision: "allow-once" });
    assertEquals((await f.store.project(id)).messages.length, 0);
  } finally {
    await f.cleanup();
  }
});

Deno.test("model-change records override the session model", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "general", model: MODEL });
    const next = { provider: "anthropic", model: "claude-opus-5" };
    await f.store.append(id, { type: "model-change", model: next, reasoning: "high" });

    const projection = await f.store.project(id);
    assertEquals(projection.model, next);
    assertEquals(projection.reasoning, "high");
  } finally {
    await f.cleanup();
  }
});

// ── Recorder round-trip ───────────────────────────────────────────────────────

Deno.test("recorder → projection round-trips a scripted turn", async () => {
  const f = await fixture();
  try {
    const { id } = await f.store.create({ profile: "coding", model: MODEL });
    const record = createRecorder(f.store, id);

    const userMessage: ChatMessage = {
      role: "user",
      content: [{ type: "text", text: "read a.ts" }],
    };
    await f.store.append(id, { type: "user", message: userMessage });

    const assistantWithCall: ChatMessage = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } }],
    };
    const toolMessage: ChatMessage = {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "c1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }],
      }],
    };
    const finalMessage: ChatMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
    };

    const events: LoopEvent[] = [
      { type: "turn-start", turnId: "t1" },
      { type: "step-start", stepId: "s1", index: 0 },
      { type: "messages", appended: [assistantWithCall] },
      { type: "tool-start", toolCallId: "c1", toolName: "read", args: { path: "a.ts" } },
      {
        type: "tool-end",
        toolCallId: "c1",
        result: { content: [{ type: "text", text: "contents" }] },
        durationMs: 3,
      },
      { type: "messages", appended: [toolMessage] },
      { type: "step-end", stepId: "s1", usage, cost },
      { type: "step-start", stepId: "s2", index: 1 },
      { type: "messages", appended: [finalMessage] },
      { type: "step-end", stepId: "s2", usage, cost },
      { type: "turn-end", reason: "completed" },
    ];
    for (const event of events) await record(event);

    const projection = await f.store.project(id);
    assertEquals(projection.messages.map((m) => m.role), ["user", "assistant", "assistant"]);
    assertEquals(projection.messages[1], assistantWithCall);
    assertEquals(projection.messages[2], finalMessage);
    assertEquals(projection.totalCost.total, 0.06);

    // The tool call and its result are still individually auditable.
    const raw = await f.store.read(id);
    assert(raw.some((r) => r.type === "tool-call"));
    assert(raw.some((r) => r.type === "tool-result"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("estimateTokens grows with content", () => {
  const small = estimateTokens([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  const large = estimateTokens([
    { role: "user", content: [{ type: "text", text: "x".repeat(4000) }] },
  ]);
  assertEquals(small, 1);
  assertEquals(large, 1000);
});

// ── Settings & credentials ────────────────────────────────────────────────────

Deno.test("settings defaults validate and merge deeply", () => {
  const base = defaultSettings();
  assertEquals(base.permissions.mode, "ask");
  assertEquals(base.compaction.thresholdRatio, 0.8);

  const merged = mergeSettings(base, { ui: { fontSize: 15 } });
  assertEquals(merged.ui.fontSize, 15);
  assertEquals(merged.ui.devMode, false);
  // Arrays replace wholesale so a rule list can be emptied.
  const cleared = mergeSettings(base, { permissions: { rules: [] } });
  assertEquals(cleared.permissions.rules, []);
});

Deno.test("settings file round-trips atomically and rejects bad values", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-settings-" });
  try {
    const path = join(dir, "settings.json");
    assertEquals((await readSettingsFile(path)).theme, "system");

    await writeJsonAtomic(path, { ...defaultSettings(), theme: "dark" });
    assertEquals((await readSettingsFile(path)).theme, "dark");

    await Deno.writeTextFile(path, JSON.stringify({ version: 1, theme: "neon" }));
    let threw = false;
    try {
      await readSettingsFile(path);
    } catch {
      threw = true;
    }
    assert(threw, "an invalid theme must be rejected, not silently defaulted");

    assertEquals(SettingsSchema.safeParse({}).success, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("credentials store, list, and delete without leaking values", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-creds-" });
  try {
    const path = join(dir, "credentials.json");
    const changes: Array<[string, boolean]> = [];
    const creds = createCredentials(path, (id, present) => changes.push([id, present]));

    assertEquals(await creds.get("anthropic"), undefined);
    await creds.set("anthropic", "sk-test");
    assertEquals(await creds.get("anthropic"), "sk-test");
    assertEquals(await creds.list(), ["anthropic"]);

    if (Deno.build.os !== "windows") {
      const mode = (await Deno.stat(path)).mode;
      assertEquals(mode !== null ? mode & 0o777 : 0o600, 0o600);
    }

    await creds.delete("anthropic");
    assertEquals(await creds.get("anthropic"), undefined);
    assertEquals(changes, [["anthropic", true], ["anthropic", false]]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("projection of an empty session is empty, not an error", () => {
  const projection = project([]);
  assertEquals(projection.messages, []);
  assertEquals(projection.title, "New session");
});

// ── Error description (§16 copy tone) ─────────────────────────────────────────

Deno.test("describeError turns a provider error into a fact and a code", () => {
  const missing = describeError(
    new AiError("E_AUTH", "anthropic: x-api-key header is required", { provider: "anthropic" }),
  );
  assertEquals(missing, { code: "E_AUTH", text: "Anthropic needs an API key" });

  // A key that was sent and refused is a different thing to fix.
  const refused = describeError(
    new AiError("E_AUTH", "anthropic: invalid x-api-key", { provider: "anthropic" }),
  );
  assertEquals(refused, { code: "E_AUTH", text: "Anthropic rejected the API key" });

  const overloaded = describeError(
    new AiError("E_OVERLOADED", "openai: 503", { provider: "openai" }),
  );
  assertEquals(overloaded, { code: "E_OVERLOADED", text: "Openai is overloaded" });
});

Deno.test("describeError passes an ordinary error through untouched", () => {
  assertEquals(describeError(new Error("the disk is full")), { text: "the disk is full" });
  assertEquals(describeError("a string"), { text: "a string" });
});

// ── Working directory (§7.2) ──────────────────────────────────────────────────

Deno.test("a session's working folder can move, and the move is recorded", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-cwd-" });
  const kv = await Deno.openKv(":memory:");
  try {
    const store = new JsonlSessionStore({
      dir: join(dir, "sessions"),
      kv,
      defaultCwd: join(dir, "start"),
    });
    const session = await store.create({
      profile: "general",
      model: { provider: "mock", model: "m" },
    });
    assertEquals((await store.info(session.id))?.cwd, join(dir, "start"));

    // Moving creates the folder, so a person can name one that does not exist.
    const target = join(dir, "project", "nested");
    const resolved = await store.setCwd(session.id, target);
    assertEquals(resolved, target);
    assertEquals((await Deno.stat(target)).isDirectory, true);

    // The index follows, so the next turn's tools operate in the new folder.
    assertEquals((await store.info(session.id))?.cwd, target);

    // And the transcript says when it moved.
    const records = await store.read(session.id);
    const change = records.find((record) => record.type === "cwd-change");
    assert(change, "expected a cwd-change record");
    assertEquals((change as { cwd: string }).cwd, target);

    await store.close();
  } finally {
    kv.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a relative folder resolves against the one in use", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-cwd-" });
  const kv = await Deno.openKv(":memory:");
  try {
    const store = new JsonlSessionStore({
      dir: join(dir, "sessions"),
      kv,
      defaultCwd: dir,
    });
    const session = await store.create({
      profile: "general",
      model: { provider: "mock", model: "m" },
    });

    assertEquals(await store.setCwd(session.id, "docs"), join(dir, "docs"));
    // And again, from there.
    assertEquals(await store.setCwd(session.id, "drafts"), join(dir, "docs", "drafts"));

    await store.close();
  } finally {
    kv.close();
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Provider spend rollup (§13.1) ─────────────────────────────────────────────

Deno.test("spend is attributed to the provider in effect at each message", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-spend-" });
  const kv = await Deno.openKv(":memory:");
  try {
    const store = new JsonlSessionStore({ dir: join(dir, "sessions"), kv, defaultCwd: dir });
    const session = await store.create({
      profile: "general",
      model: { provider: "anthropic", model: "claude-sonnet-5" },
    });

    const assistant = (total: number) => ({
      type: "assistant" as const,
      message: { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] },
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 10,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
      stepId: "s",
    });

    await store.append(session.id, assistant(0.10));
    await store.append(session.id, assistant(0.20));

    // Switching model mid-session must move later spend to the new provider.
    await store.append(session.id, {
      type: "model-change",
      model: { provider: "openai", model: "gpt-5" },
    });
    await store.append(session.id, assistant(0.05));

    const spend = await store.spend();
    const anthropic = spend.find((entry) => entry.provider === "anthropic");
    const openai = spend.find((entry) => entry.provider === "openai");

    assertEquals(anthropic?.cost.total.toFixed(2), "0.30");
    assertEquals(anthropic?.messages, 2);
    assertEquals(anthropic?.usage.cachedInputTokens, 20);
    assertEquals(openai?.cost.total.toFixed(2), "0.05");
    assertEquals(openai?.messages, 1);

    // And it is a lifetime total, not a per-session one.
    const second = await store.create({
      profile: "general",
      model: { provider: "anthropic", model: "claude-sonnet-5" },
    });
    await store.append(second.id, assistant(1));
    assertEquals(
      (await store.spend()).find((e) => e.provider === "anthropic")?.cost.total.toFixed(2),
      "1.30",
    );

    await store.close();
  } finally {
    kv.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("reindex rebuilds the spend rollup rather than doubling it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-spend-" });
  const kv = await Deno.openKv(":memory:");
  try {
    const store = new JsonlSessionStore({ dir: join(dir, "sessions"), kv, defaultCwd: dir });
    const session = await store.create({
      profile: "general",
      model: { provider: "anthropic", model: "claude-sonnet-5" },
    });
    await store.append(session.id, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      cost: { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      stepId: "s",
    });
    assertEquals((await store.spend())[0]?.cost.total, 0.5);

    await store.reindex();
    assertEquals((await store.spend())[0]?.cost.total, 0.5);
    assertEquals((await store.spend())[0]?.messages, 1);

    await store.close();
  } finally {
    kv.close();
    await Deno.remove(dir, { recursive: true });
  }
});
