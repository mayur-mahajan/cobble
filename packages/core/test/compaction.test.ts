/** Compaction boundary selection and the auto-trigger (PLAN.md §8.3). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin, Catalog } from "@cobble/ai";
import { MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { AgentHandle, loopPlugin } from "@cobble/loop";
import {
  chooseBoundary,
  commandsPlugin,
  compactionPlugin,
  Compactor,
  createRecorder,
  credentialsPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
  SUMMARY_PROMPT,
} from "../mod.ts";
import type { SessionRecord } from "../mod.ts";

const MODEL = { provider: "mock", model: "tiny" };

/** A catalog whose context window is small enough to overflow on purpose. */
const TINY_CATALOG = `version: 1
providers:
  mock:
    displayName: Mock
    models:
      - model: tiny
        displayName: Tiny
        contextWindow: 400
        maxOutputTokens: 200
        thinkingStyle: none
        pricing: { inputPerMTok: 1, outputPerMTok: 2 }
        supports: { tools: false, images: false, reasoning: false, promptCaching: false }
`;

function record(
  id: string,
  parentId: string | null,
  body: Partial<SessionRecord> & { type: SessionRecord["type"] },
): SessionRecord {
  return {
    v: 1,
    id,
    parentId,
    sessionId: "s",
    ts: new Date().toISOString(),
    ...body,
  } as SessionRecord;
}

const userRecord = (id: string, parent: string | null, text: string) =>
  record(id, parent, {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  } as never);

const assistantRecord = (id: string, parent: string | null, text: string) =>
  record(id, parent, {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    stepId: "s1",
  } as never);

const toolCallRecord = (id: string, parent: string | null) =>
  record(id, parent, {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", args: {} }],
    },
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    stepId: "s1",
  } as never);

// ── Boundary selection ────────────────────────────────────────────────────────

Deno.test("a short conversation is not worth compacting", () => {
  const result = chooseBoundary(
    [userRecord("1", null, "hi"), assistantRecord("2", "1", "hello")],
    1000,
  );
  assertEquals(result.coversUpTo, undefined);
  assertEquals(result.head, []);
});

Deno.test("the boundary keeps roughly keepTailTokens and starts on a user message", () => {
  const filler = "x".repeat(400); // ~100 tokens each
  const records: SessionRecord[] = [];
  let parent: string | null = null;
  for (let i = 0; i < 10; i++) {
    const u = userRecord(`u${i}`, parent, `${filler} question ${i}`);
    records.push(u);
    const a = assistantRecord(`a${i}`, u.id, `${filler} answer ${i}`);
    records.push(a);
    parent = a.id;
  }

  const result = chooseBoundary(records, 300);
  assert(result.coversUpTo, "expected a boundary");
  assert(result.head.length > 0);
  assert(result.tail.length > 0);
  assertEquals(result.head.length + result.tail.length, 20);
  // The kept tail begins a fresh exchange.
  assertEquals(result.tail[0]?.role, "user");
});

Deno.test("the boundary never separates a tool call from its results", () => {
  const records: SessionRecord[] = [];
  let parent: string | null = null;
  const filler = "y".repeat(2000);

  for (let i = 0; i < 6; i++) {
    const u = userRecord(`u${i}`, parent, `${filler} ${i}`);
    const call = toolCallRecord(`c${i}`, u.id);
    const a = assistantRecord(`a${i}`, call.id, `${filler} done ${i}`);
    records.push(u, call, a);
    parent = a.id;
  }

  const result = chooseBoundary(records, 600);
  // Whatever the split, the kept tail must not open with a tool-call message
  // whose results were summarised away.
  const first = result.tail[0];
  if (first) {
    const opensWithToolCall = first.content.some((p) => p.type === "tool-call");
    assertEquals(opensWithToolCall, false);
  }
});

// ── End-to-end compaction ─────────────────────────────────────────────────────

interface Harness {
  ctx: Context;
  provider: MockProvider;
  sessionId: string;
  cleanup: () => Promise<void>;
}

async function harness(steps: ScriptedStep[]): Promise<Harness> {
  const home = await Deno.makeTempDir({ prefix: "cobble-compact-" });
  const ctx = Context.create();
  const provider = new MockProvider(steps);

  ctx.plugin(pathsPlugin, { home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(commandsPlugin);
  ctx.plugin(compactionPlugin);
  await ctx.settle();

  ctx.llm.catalog.upsert(Catalog.fromYaml(TINY_CATALOG).list("mock"));
  // Scale the kept tail to the tiny context window this harness uses.
  await ctx.settings.update({ compaction: { keepTailTokens: 300 } });
  const session = await ctx.sessions.create({
    profile: "general",
    model: MODEL,
    cwd: join(home, "work"),
  });

  return {
    ctx,
    provider,
    sessionId: session.id,
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

async function fill(h: Harness, exchanges: number): Promise<void> {
  const filler = "z".repeat(800);
  for (let i = 0; i < exchanges; i++) {
    await h.ctx.sessions.append(h.sessionId, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: `${filler} question ${i}` }] },
    });
    await h.ctx.sessions.append(h.sessionId, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: `${filler} answer ${i}` }] },
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      stepId: `s${i}`,
    });
  }
}

Deno.test("manual compaction writes a summary record and shrinks the projection", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "## Goal\nShip the thing." }] }]);
  try {
    await fill(h, 8);
    const before = await h.ctx.sessions.project(h.sessionId);

    const result = await h.ctx.compaction.compact(h.sessionId, { trigger: "manual" });
    assertEquals(result.compacted, true);
    assertStringIncludes(result.summary!, "## Goal");

    const after = await h.ctx.sessions.project(h.sessionId);
    assert(after.messages.length < before.messages.length);
    assertStringIncludes(
      (after.messages[0]!.content[0] as { text: string }).text,
      "<conversation summary>",
    );
    // Spend is a fact about what was sent, so it survives compaction.
    assertEquals(after.totalCost.total, before.totalCost.total);

    // The summarisation request carried the plan's prompt template.
    const summarisationRequest = h.provider.requests.at(-1)!;
    const last = summarisationRequest.messages.at(-1)!;
    assertStringIncludes((last.content[0] as { text: string }).text, "## Key decisions");
  } finally {
    await h.cleanup();
  }
});

Deno.test("manual compaction accepts extra instructions", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "summary" }] }]);
  try {
    await fill(h, 8);
    await h.ctx.compaction.compact(h.sessionId, { instructions: "keep every file path" });
    const last = h.provider.requests.at(-1)!.messages.at(-1)!;
    assertStringIncludes((last.content[0] as { text: string }).text, "keep every file path");
  } finally {
    await h.cleanup();
  }
});

Deno.test("compaction declines when there is nothing to compact", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "summary" }] }]);
  try {
    const result = await h.ctx.compaction.compact(h.sessionId);
    assertEquals(result.compacted, false);
    assertStringIncludes(result.reason!, "nothing to compact");
  } finally {
    await h.cleanup();
  }
});

Deno.test("auto-compaction fires from loop/pre-step when the context overflows", async () => {
  // First request: the summariser. Second: the actual step, post-compaction.
  const h = await harness([
    { parts: [{ kind: "text", text: "## Goal\nCondensed." }] },
    { parts: [{ kind: "text", text: "Carrying on." }] },
  ]);
  try {
    await fill(h, 10);
    const compactions: string[] = [];
    h.ctx.on("compaction/done", (_id, trigger) => compactions.push(trigger));

    const projection = await h.ctx.sessions.project(h.sessionId);
    const agent = new AgentHandle(h.ctx, {
      model: MODEL,
      systemPrompt: "You are Cobble.",
      tools: [],
      cwd: "/tmp",
      sessionId: h.sessionId,
    });
    agent.setMessages(projection.messages);

    const record = createRecorder(h.ctx.sessions, h.sessionId);
    for await (const event of agent.prompt([{ type: "text", text: "and now?" }])) {
      await record(event);
    }

    assertEquals(compactions, ["auto"]);
    // The step's request was rebuilt from the compacted projection, so it is
    // much shorter than the raw history would have been.
    const stepRequest = h.provider.requests.at(-1)!;
    assert(
      stepRequest.messages.length < projection.messages.length,
      `expected a rebuilt request, got ${stepRequest.messages.length} messages`,
    );
    assertStringIncludes(JSON.stringify(stepRequest.messages), "<conversation summary>");
  } finally {
    await h.cleanup();
  }
});

Deno.test("auto-compaction is skipped when the setting is off", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "reply" }] }]);
  try {
    await h.ctx.settings.update({ compaction: { auto: false } });
    await fill(h, 10);

    const compactor = new Compactor({ ctx: h.ctx, sessions: h.ctx.sessions });
    const projection = await h.ctx.sessions.project(h.sessionId);
    assertEquals(compactor.shouldCompact(projection.messages, MODEL), false);
  } finally {
    await h.cleanup();
  }
});

Deno.test("the summary prompt is a customisable waterfall", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "summary" }] }]);
  try {
    h.ctx.on(
      "compaction/prompt",
      ((payload: { prompt: string }) => ({
        ...payload,
        prompt: `${payload.prompt}\n\nAlso note the weather.`,
      })) as never,
    );

    await fill(h, 8);
    await h.ctx.compaction.compact(h.sessionId);
    const last = h.provider.requests.at(-1)!.messages.at(-1)!;
    assertStringIncludes((last.content[0] as { text: string }).text, "Also note the weather.");
    assert(SUMMARY_PROMPT.includes("## Next steps"));
  } finally {
    await h.cleanup();
  }
});

Deno.test("/compact reports the token saving", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "## Goal\nDone." }] }]);
  try {
    await fill(h, 8);
    const outcome = await h.ctx.commands.execute("/compact focus on decisions", h.sessionId);
    assert(outcome.kind === "message");
    assertStringIncludes(outcome.text, "Compacted");
    assertStringIncludes(outcome.text, "→");
  } finally {
    await h.cleanup();
  }
});
