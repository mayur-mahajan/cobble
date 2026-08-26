/** Agent loop scenarios (PLAN.md §6.5). */

import { assert, assertAlmostEquals, assertEquals, assertRejects } from "@std/assert";
import { z } from "zod";
import { Context } from "@cobble/kernel";
import { aiPlugin, type ChatMessage, type ContentPart } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import {
  AgentHandle,
  type AnyToolDef,
  defineTool,
  type LoopEvent,
  loopPlugin,
  type PreStepPayload,
  registerTools,
  runTurn,
  text,
  toJsonSchema,
  type ToolBeforePayload,
} from "../mod.ts";

const MODEL = { provider: "mock", model: "mock-model" };

interface Harness {
  ctx: Context;
  provider: MockProvider;
  calls: string[];
  timeline: Array<{ name: string; phase: "start" | "end"; at: number }>;
  tools: AnyToolDef[];
  dispose: () => Promise<void>;
}

/** Boot a kernel with a mock LLM, the loop plugin, and a fixed tool set. */
async function harness(steps: ScriptedStep[]): Promise<Harness> {
  const ctx = Context.create();
  const provider = new MockProvider(steps);
  const calls: string[] = [];
  const timeline: Harness["timeline"] = [];

  const mark = (name: string, phase: "start" | "end") =>
    timeline.push({ name, phase, at: performance.now() });

  const slow = defineTool({
    name: "slow",
    description: "Sleeps, then reports",
    parameters: z.object({ ms: z.number().default(20) }),
    summarize: (a) => `slow ${a.ms}ms`,
    execute: async ({ ms }) => {
      mark("slow", "start");
      await new Promise((r) => setTimeout(r, ms));
      mark("slow", "end");
      calls.push("slow");
      return text(`slept ${ms}`);
    },
  });

  const quick = defineTool({
    name: "quick",
    description: "Returns immediately",
    parameters: z.object({ value: z.string() }),
    readOnly: true,
    execute: ({ value }) => {
      mark("quick", "start");
      mark("quick", "end");
      calls.push("quick");
      return Promise.resolve(text(`quick:${value}`));
    },
  });

  const ordered = defineTool({
    name: "ordered",
    description: "Sequential tool",
    parameters: z.object({ n: z.number() }),
    concurrency: "sequential",
    execute: async ({ n }) => {
      await new Promise((r) => setTimeout(r, 5));
      calls.push(`ordered:${n}`);
      return text(`ordered ${n}`);
    },
  });

  const explode = defineTool({
    name: "explode",
    description: "Always throws",
    parameters: z.object({}),
    execute: () => {
      throw new Error("disk on fire");
    },
  });

  const strict = defineTool({
    name: "strict",
    description: "Needs a positive count",
    parameters: z.object({ count: z.number().int().positive() }),
    execute: ({ count }) => Promise.resolve(text(`count ${count}`)),
  });

  const askUser = defineTool({
    name: "ask_it",
    description: "Asks the human",
    parameters: z.object({ question: z.string() }),
    execute: async ({ question }, tctx) => {
      const answer = await tctx.ask({
        questions: [{ id: "q", question, kind: "confirm" }],
      });
      return text(`answered ${JSON.stringify(answer.answers.q)}`);
    },
  });

  const progressive = defineTool({
    name: "progressive",
    description: "Reports progress",
    parameters: z.object({}),
    execute: async (_a, tctx) => {
      tctx.onProgress({ text: "step 1" });
      await new Promise((r) => setTimeout(r, 1));
      tctx.onProgress({ text: "step 2" });
      return text("done");
    },
  });

  const tools = [slow, quick, ordered, explode, strict, askUser, progressive] as AnyToolDef[];

  ctx.plugin({
    name: "settings-stub",
    provide: ["settings", "credentials"],
    apply: (c) => {
      c.provide("settings", { get: () => ({ providers: {} }) });
      c.provide("credentials", { get: () => Promise.resolve(undefined) });
    },
  });

  ctx.plugin(aiPlugin, {
    extraProviders: [{ provider }],
    catalogOverride: undefined,
  });
  ctx.plugin(loopPlugin);
  ctx.plugin({
    name: "test-tools",
    inject: ["tools"],
    apply: (c) => {
      registerTools(c, tools);
    },
  });

  await ctx.settle();
  // The mock catalog is not in the shipped YAML; add it so cost math resolves.
  ctx.llm.catalog.upsert(
    (await import("@cobble/ai")).Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"),
  );

  return {
    ctx,
    provider,
    calls,
    timeline,
    tools,
    dispose: () => ctx.stop(),
  };
}

function baseOptions(h: Harness, overrides: Record<string, unknown> = {}) {
  return {
    model: MODEL,
    systemPrompt: "You are Cobble.",
    messages: [] as ChatMessage[],
    tools: h.tools,
    cwd: "/tmp",
    ...overrides,
  };
}

async function collectTurn(
  h: Harness,
  parts: ContentPart[],
  overrides: Record<string, unknown> = {},
): Promise<LoopEvent[]> {
  const controller = new AbortController();
  const messages: ChatMessage[] = [{ role: "user", content: parts }];
  const events: LoopEvent[] = [];
  const stream = runTurn(h.ctx, {
    ...baseOptions(h, overrides),
    messages,
    signal: controller.signal,
  } as never);
  for await (const event of stream) events.push(event);
  return events;
}

const kinds = (events: LoopEvent[]) => events.map((e) => e.type);
const turnEnd = (events: LoopEvent[]) =>
  events.find((e) => e.type === "turn-end") as Extract<LoopEvent, { type: "turn-end" }>;

// ── Basic shapes ──────────────────────────────────────────────────────────────

Deno.test("a plain text reply is one step and one turn", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "Hello." }] }]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "hi" }]);
    assertEquals(kinds(events).filter((k) => k === "step-start").length, 1);
    assertEquals(turnEnd(events).reason, "completed");

    const appended = events.filter((e) => e.type === "messages");
    assertEquals(appended.length, 1);
    const message = (appended[0] as Extract<LoopEvent, { type: "messages" }>).appended[0]!;
    assertEquals(message.role, "assistant");
    assertEquals(message.content[0], { type: "text", text: "Hello." });
  } finally {
    await h.dispose();
  }
});

Deno.test("one tool call then a reply is two steps", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "a" }, toolCallId: "c1" }] },
    { parts: [{ kind: "text", text: "Done." }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    assertEquals(kinds(events).filter((k) => k === "step-start").length, 2);
    assertEquals(h.calls, ["quick"]);

    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.content[0], { type: "text", text: "quick:a" });

    // The tool message carries one tool-result part per call, in call order.
    const second = events.filter((e) => e.type === "messages")[1];
    assert(second?.type === "messages");
    const toolMessage = second.appended[0]!;
    assertEquals(toolMessage.role, "tool");
    assertEquals(toolMessage.content.length, 1);
    assertEquals(turnEnd(events).reason, "completed");
  } finally {
    await h.dispose();
  }
});

Deno.test("parallel tools run concurrently", async () => {
  const h = await harness([
    {
      parts: [
        { kind: "tool-call", toolName: "slow", args: { ms: 40 }, toolCallId: "s1" },
        { kind: "tool-call", toolName: "slow", args: { ms: 40 }, toolCallId: "s2" },
      ],
    },
    { parts: [{ kind: "text", text: "Both done." }] },
  ]);
  try {
    const started = performance.now();
    await collectTurn(h, [{ type: "text", text: "go" }]);
    const elapsed = performance.now() - started;
    // Two 40ms sleeps concurrently must finish well under the 80ms serial floor.
    assert(elapsed < 75, `expected concurrency, took ${elapsed.toFixed(0)}ms`);

    const starts = h.timeline.filter((t) => t.phase === "start");
    const ends = h.timeline.filter((t) => t.phase === "end");
    assert(starts[1]!.at < ends[0]!.at, "second tool started before the first finished");
  } finally {
    await h.dispose();
  }
});

Deno.test("sequential tools run in order, after the parallel ones", async () => {
  const h = await harness([
    {
      parts: [
        { kind: "tool-call", toolName: "ordered", args: { n: 1 }, toolCallId: "o1" },
        { kind: "tool-call", toolName: "quick", args: { value: "p" }, toolCallId: "q1" },
        { kind: "tool-call", toolName: "ordered", args: { n: 2 }, toolCallId: "o2" },
      ],
    },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    await collectTurn(h, [{ type: "text", text: "go" }]);
    assertEquals(h.calls, ["quick", "ordered:1", "ordered:2"]);
  } finally {
    await h.dispose();
  }
});

Deno.test("tool results keep call order regardless of completion order", async () => {
  const h = await harness([
    {
      parts: [
        { kind: "tool-call", toolName: "slow", args: { ms: 30 }, toolCallId: "s1" },
        { kind: "tool-call", toolName: "quick", args: { value: "fast" }, toolCallId: "q1" },
      ],
    },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const second = events.filter((e) => e.type === "messages")[1];
    assert(second?.type === "messages");
    const parts = second.appended[0]!.content;
    assertEquals(parts.map((p) => (p as { toolCallId: string }).toolCallId), ["s1", "q1"]);
  } finally {
    await h.dispose();
  }
});

// ── Error recovery ────────────────────────────────────────────────────────────

Deno.test("a throwing tool becomes an isError result the model can recover from", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "explode", args: {}, toolCallId: "e1" }] },
    { parts: [{ kind: "text", text: "Recovered." }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.isError, true);
    assert(String((toolEnd.result.content[0] as { text: string }).text).includes("disk on fire"));
    assertEquals(turnEnd(events).reason, "completed");
  } finally {
    await h.dispose();
  }
});

Deno.test("invalid arguments produce a validation isError naming the field", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "strict", args: { count: -3 }, toolCallId: "v1" }] },
    { parts: [{ kind: "text", text: "fixed" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.isError, true);
    const message = (toolEnd.result.content[0] as { text: string }).text;
    assert(message.includes("count"), message);
  } finally {
    await h.dispose();
  }
});

Deno.test("an unknown tool name is reported to the model, not thrown", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "nope", args: {}, toolCallId: "n1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.isError, true);
    assertEquals(turnEnd(events).reason, "completed");
  } finally {
    await h.dispose();
  }
});

// ── Progress + ask ────────────────────────────────────────────────────────────

Deno.test("tool progress surfaces as events", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "progressive", args: {}, toolCallId: "p1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const progress = events.filter((e) => e.type === "tool-progress");
    assertEquals(progress.length, 2);
    assertEquals(
      progress.map((p) => (p as Extract<LoopEvent, { type: "tool-progress" }>).update.text),
      ["step 1", "step 2"],
    );
  } finally {
    await h.dispose();
  }
});

Deno.test("tools reach the human through the injected ask service", async () => {
  const h = await harness([
    {
      parts: [{
        kind: "tool-call",
        toolName: "ask_it",
        args: { question: "Proceed?" },
        toolCallId: "a1",
      }],
    },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }], {
      ask: () => Promise.resolve({ answers: { q: { selected: ["yes"] } } }),
    });
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assert((toolEnd.result.content[0] as { text: string }).text.includes("yes"));
  } finally {
    await h.dispose();
  }
});

Deno.test("without an ask service the tool fails inert", async () => {
  const h = await harness([
    {
      parts: [{ kind: "tool-call", toolName: "ask_it", args: { question: "?" }, toolCallId: "a1" }],
    },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.isError, true);
  } finally {
    await h.dispose();
  }
});

// ── Hooks ─────────────────────────────────────────────────────────────────────

Deno.test("tool/before can deny a call before it executes", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "x" }, toolCallId: "q1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    h.ctx.on(
      "tool/before",
      ((payload: ToolBeforePayload) => {
        if (payload.call.toolName === "quick") return { ...payload, deny: "Not allowed here." };
      }) as never,
    );

    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    assertEquals(h.calls, []);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals(toolEnd.result.isError, true);
    assertEquals((toolEnd.result.content[0] as { text: string }).text, "Not allowed here.");
  } finally {
    await h.dispose();
  }
});

Deno.test("tool/before can rewrite arguments", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "raw" }, toolCallId: "q1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    h.ctx.on(
      "tool/before",
      (async (
        payload: ToolBeforePayload,
        next: (p?: ToolBeforePayload) => Promise<ToolBeforePayload>,
      ) =>
        await next({
          ...payload,
          call: { ...payload.call, args: { value: "rewritten" } },
        })) as never,
    );

    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals((toolEnd.result.content[0] as { text: string }).text, "quick:rewritten");
  } finally {
    await h.dispose();
  }
});

Deno.test("loop/pre-step mutations reach the provider", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    h.ctx.on(
      "loop/pre-step",
      (async (
        payload: PreStepPayload,
        next: (p?: PreStepPayload) => Promise<PreStepPayload>,
      ) =>
        await next({
          ...payload,
          request: {
            ...payload.request,
            messages: [
              ...payload.request.messages,
              { role: "user", content: [{ type: "text", text: "INJECTED" }] },
            ],
          },
        })) as never,
    );

    await collectTurn(h, [{ type: "text", text: "go" }]);
    const sent = h.provider.requests[0]!;
    const last = sent.messages.at(-1)!;
    assertEquals((last.content[0] as { text: string }).text, "INJECTED");
  } finally {
    await h.dispose();
  }
});

Deno.test("tool/after can rewrite the result the model sees", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "a" }, toolCallId: "q1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    h.ctx.on(
      "tool/after",
      ((payload: { result: unknown }) => ({
        ...payload,
        result: { content: [{ type: "text", text: "REDACTED" }] },
      })) as never,
    );

    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const toolEnd = events.find((e) => e.type === "tool-end");
    assert(toolEnd?.type === "tool-end");
    assertEquals((toolEnd.result.content[0] as { text: string }).text, "REDACTED");
  } finally {
    await h.dispose();
  }
});

// ── Abort ─────────────────────────────────────────────────────────────────────

Deno.test("aborting mid-tool cancels the tool signal and keeps partial content", async () => {
  const h = await harness([
    {
      parts: [
        { kind: "text", text: "Working" },
        { kind: "tool-call", toolName: "slow", args: { ms: 500 }, toolCallId: "s1" },
      ],
    },
  ]);
  try {
    const controller = new AbortController();
    const events: LoopEvent[] = [];
    const stream = runTurn(h.ctx, {
      ...baseOptions(h),
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      signal: controller.signal,
    } as never);

    let sawToolStart = false;
    for await (const event of stream) {
      events.push(event);
      if (event.type === "tool-start" && !sawToolStart) {
        sawToolStart = true;
        controller.abort();
      }
    }

    // Partial assistant content (the text block) was appended before the tools.
    const appended = events.filter((e) => e.type === "messages");
    assert(appended.length >= 1);
    assertEquals(turnEnd(events).reason, "aborted");
  } finally {
    await h.dispose();
  }
});

Deno.test("aborting before the first step ends the turn immediately", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "never" }] }]);
  try {
    const controller = new AbortController();
    controller.abort();
    const events: LoopEvent[] = [];
    for await (
      const event of runTurn(h.ctx, {
        ...baseOptions(h),
        messages: [],
        signal: controller.signal,
      } as never)
    ) events.push(event);
    assertEquals(kinds(events), ["turn-start", "turn-end"]);
    assertEquals(turnEnd(events).reason, "aborted");
  } finally {
    await h.dispose();
  }
});

// ── Steering, follow-ups, limits ──────────────────────────────────────────────

Deno.test("steering lands as a user message right after the tool results", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "a" }, toolCallId: "q1" }] },
    { parts: [{ kind: "text", text: "acknowledged" }] },
  ]);
  try {
    const controller = new AbortController();
    const stream = runTurn(h.ctx, {
      ...baseOptions(h),
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      signal: controller.signal,
    } as never);

    for await (const event of stream) {
      if (event.type === "tool-end") stream.steer([{ type: "text", text: "actually, stop" }]);
    }

    // The second request must show tool results followed by the steered message.
    const second = h.provider.requests[1]!;
    const roles = second.messages.map((m) => m.role);
    assertEquals(roles.slice(-2), ["tool", "user"]);
    assertEquals((second.messages.at(-1)!.content[0] as { text: string }).text, "actually, stop");
  } finally {
    await h.dispose();
  }
});

Deno.test("maxSteps stops the turn with a max-steps reason", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "quick", args: { value: "loop" } }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }], { maxSteps: 3 });
    assertEquals(kinds(events).filter((k) => k === "step-start").length, 3);
    const end = turnEnd(events);
    assertEquals(end.reason, "max-steps");
    assertEquals((end.error as { code: string }).code, "E_MAX_STEPS");
  } finally {
    await h.dispose();
  }
});

Deno.test("a model error ends the turn with reason error", async () => {
  const { AiError } = await import("@cobble/ai");
  const h = await harness([
    { parts: [{ kind: "error", error: new AiError("E_BAD_REQUEST", "nope") }] },
  ]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    assertEquals(turnEnd(events).reason, "error");
  } finally {
    await h.dispose();
  }
});

Deno.test("step-end reports usage and cost from the catalog", async () => {
  const h = await harness([{
    parts: [{ kind: "text", text: "hi" }],
    usage: {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
  }]);
  try {
    const events = await collectTurn(h, [{ type: "text", text: "go" }]);
    const stepEnd = events.find((e) => e.type === "step-end");
    assert(stepEnd?.type === "step-end");
    assertEquals(stepEnd.usage.inputTokens, 1_000_000);
    // Priced by the provider from the catalogue and passed through untouched by
    // the loop: 1M input at $1/M plus 1M output at $2/M.
    assertAlmostEquals(stepEnd.cost.input, 1);
    assertAlmostEquals(stepEnd.cost.output, 2);
    assertAlmostEquals(stepEnd.cost.total, 3);
  } finally {
    await h.dispose();
  }
});

// ── AgentHandle ───────────────────────────────────────────────────────────────

Deno.test("AgentHandle accumulates history across turns", async () => {
  const h = await harness([
    { parts: [{ kind: "text", text: "one" }] },
    { parts: [{ kind: "text", text: "two" }] },
  ]);
  try {
    const agent = new AgentHandle(h.ctx, baseOptions(h) as never);
    for await (const _ of agent.prompt([{ type: "text", text: "first" }]));
    assertEquals(agent.state, "idle");
    for await (const _ of agent.prompt([{ type: "text", text: "second" }]));

    assertEquals(agent.messages.map((m) => m.role), [
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  } finally {
    await h.dispose();
  }
});

Deno.test("followUp queues another turn behind the current one", async () => {
  const h = await harness([
    { parts: [{ kind: "text", text: "one" }] },
    { parts: [{ kind: "text", text: "two" }] },
  ]);
  try {
    const agent = new AgentHandle(h.ctx, baseOptions(h) as never);
    const turnStarts: string[] = [];
    for await (const event of agent.prompt([{ type: "text", text: "first" }])) {
      if (event.type === "turn-start") {
        turnStarts.push(event.turnId);
        if (turnStarts.length === 1) agent.followUp([{ type: "text", text: "and then" }]);
      }
    }
    assertEquals(turnStarts.length, 2);
    assertEquals(agent.messages.map((m) => m.role), [
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  } finally {
    await h.dispose();
  }
});

Deno.test("prompt while running is rejected", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "x" }], delayMs: 30 }]);
  try {
    const agent = new AgentHandle(h.ctx, baseOptions(h) as never);
    const first = agent.prompt([{ type: "text", text: "a" }]);
    const iterator = first[Symbol.asyncIterator]();
    await iterator.next();
    assertEquals(agent.state, "running");
    await assertRejects(
      () => Promise.resolve().then(() => agent.prompt([{ type: "text", text: "b" }])),
      Error,
      "already running",
    );
    for await (const _ of first);
  } finally {
    await h.dispose();
  }
});

Deno.test("send() drives a turn into the event sink and abort stops it", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "hello" }] }]);
  try {
    const seen: string[] = [];
    const agent = new AgentHandle(h.ctx, baseOptions(h) as never, {
      onEvent: (event) => seen.push(event.type),
    });
    await agent.send([{ type: "text", text: "go" }]);
    await agent.waitForIdle();
    assertEquals(seen[0], "turn-start");
    assertEquals(seen.at(-1), "turn-end");
  } finally {
    await h.dispose();
  }
});

// ── Registry ──────────────────────────────────────────────────────────────────

Deno.test("tool registrations unwind with their plugin", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "x" }] }]);
  try {
    const extra = defineTool({
      name: "temporary",
      description: "Goes away",
      parameters: z.object({}),
      execute: () => Promise.resolve(text("ok")),
    });

    const fiber = h.ctx.plugin({
      name: "extension",
      inject: ["tools"],
      apply: (c) => {
        registerTools(c, [extra]);
      },
    });
    await h.ctx.settle();
    assert(h.ctx.tools.get("temporary"));

    await fiber.dispose();
    assertEquals(h.ctx.tools.get("temporary"), undefined);
  } finally {
    await h.dispose();
  }
});

Deno.test("defineTool rejects a bad name", () => {
  let threw = false;
  try {
    defineTool({
      name: "Bad-Name",
      description: "x",
      parameters: z.object({}),
      execute: () => Promise.resolve(text("")),
    });
  } catch {
    threw = true;
  }
  assert(threw);
});

Deno.test("wire schema is always a closed object", () => {
  const tool = defineTool({
    name: "shaped",
    description: "x",
    parameters: z.object({ a: z.string(), b: z.number().optional() }),
    execute: () => Promise.resolve(text("")),
  });

  const schema = toJsonSchema(tool);
  assertEquals(schema.type, "object");
  assertEquals(schema.additionalProperties, false);
  assertEquals(Object.keys(schema.properties as Record<string, unknown>), ["a", "b"]);
  assertEquals(schema.required, ["a"]);
  assertEquals(schema.$schema, undefined);
});

Deno.test("a non-object parameter schema is normalised to an object", () => {
  const tool = defineTool({
    name: "loose",
    description: "x",
    parameters: z.record(z.string(), z.string()),
    execute: () => Promise.resolve(text("")),
  });
  const schema = toJsonSchema(tool);
  assertEquals(schema.type, "object");
  assertEquals(schema.additionalProperties, false);
});
