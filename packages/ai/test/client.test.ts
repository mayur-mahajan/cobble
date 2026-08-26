/** LlmClient, catalog, cost math, retry policy, SSE parser (PLAN.md §5.7). */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { assertSnapshot } from "@std/testing/snapshot";
import { availableModels, Catalog, computeCost, configuredProviders } from "../src/catalog.ts";
import { LlmClient } from "../src/client.ts";
import { parseSse, sseBody } from "../src/sse.ts";
import { repairJson } from "../src/http.ts";
import {
  AiError,
  type ModelInfo,
  type StreamEvent,
  type Usage,
  ZERO_COST,
  ZERO_USAGE,
} from "../src/types.ts";
import { MOCK_CATALOG_YAML, mockModelInfo, MockProvider } from "../testing.ts";
import { collect, summarize } from "./helpers.ts";

const MODEL = { provider: "mock", model: "mock-model" };

function client(steps: Parameters<MockProvider["script"]>[0] = []): {
  llm: LlmClient;
  provider: MockProvider;
  slept: number[];
} {
  const slept: number[] = [];
  const llm = new LlmClient({
    catalog: Catalog.fromYaml(MOCK_CATALOG_YAML),
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  const provider = new MockProvider(steps);
  llm.registerProvider(provider, { apiKey: "k" });
  return { llm, provider, slept };
}

// ── Catalog ───────────────────────────────────────────────────────────────────

Deno.test("catalog loads the shipped YAML with pricing and capabilities", async () => {
  const catalog = await Catalog.load();
  const sonnet = catalog.get({ provider: "anthropic", model: "claude-sonnet-5" });
  assert(sonnet, "expected claude-sonnet-5 in the seed catalog");
  assertEquals(sonnet.contextWindow, 1_000_000);
  assertEquals(sonnet.thinkingStyle, "adaptive");
  assertEquals(sonnet.pricing?.inputPerMTok, 3);
  assert(catalog.list("openai").length > 0);
  assert(catalog.list("google").length > 0);
  assertEquals(catalog.providerInfo("anthropic")?.baseUrl, "https://api.anthropic.com");
});

Deno.test("catalog rejects a malformed file rather than silently dropping models", () => {
  assertThrows(() => Catalog.fromYaml("version: 2\nproviders: {}\n"));
});

Deno.test("catalog.upsert merges live listings over the seed", async () => {
  const catalog = await Catalog.load();
  const before = catalog.get({ provider: "anthropic", model: "claude-sonnet-5" })!;
  catalog.upsert([{ ...before, displayName: "Renamed" }]);
  const after = catalog.get({ provider: "anthropic", model: "claude-sonnet-5" })!;
  assertEquals(after.displayName, "Renamed");
  assertEquals(after.pricing?.inputPerMTok, 3);
});

// ── Cost math ─────────────────────────────────────────────────────────────────

const priced: ModelInfo = mockModelInfo("priced", {
  pricing: {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheReadPerMTok: 0.3,
    cacheWritePerMTok: 3.75,
  },
});

Deno.test("cost splits input, cache read, cache write, and output", () => {
  const usage: Usage = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
    reasoningTokens: 0,
  };
  const cost = computeCost(usage, priced);
  assertEquals(cost.input, 3);
  assertEquals(cost.output, 15);
  assertEquals(cost.cacheRead, 0.3);
  assertEquals(cost.cacheWrite, 3.75);
  assertEquals(cost.total, 22.05);
});

Deno.test("a model with no pricing reports zero with costUnknown", () => {
  const cost = computeCost(
    {
      inputTokens: 5000,
      outputTokens: 5000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    mockModelInfo("free", { pricing: undefined }),
  );
  assertEquals(cost.total, 0);
  assertEquals(cost.costUnknown, true);
});

Deno.test("reasoning tokens bill as output, not double-counted", () => {
  const cost = computeCost(
    {
      inputTokens: 0,
      outputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 400_000,
    },
    priced,
  );
  assertEquals(cost.total, 15);
});

// ── SSE parsing ───────────────────────────────────────────────────────────────

Deno.test("sse parser handles CRLF, comments, multi-line data, and a missing trailer", async () => {
  const text = ": keep-alive\r\n" +
    "event: one\r\n" +
    "data: line1\r\n" +
    "data: line2\r\n" +
    "id: 7\r\n" +
    "\r\n" +
    'data: {"a":1}\n' +
    "\n" +
    "event: last\n" +
    "data: no-trailing-blank";

  const messages = [];
  for await (const m of parseSse(sseBody(text))) messages.push(m);

  assertEquals(messages.length, 3);
  assertEquals(messages[0], { event: "one", data: "line1\nline2", id: "7" });
  assertEquals(messages[1]!.data, '{"a":1}');
  assertEquals(messages[2], { event: "last", data: "no-trailing-blank", id: "7" });
});

Deno.test("sse parser survives a body split mid-line", async () => {
  const chunks = ["data: he", "llo\n\ndata: wor", "ld\n\n"];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  const out = [];
  for await (const m of parseSse(stream)) out.push(m.data);
  assertEquals(out, ["hello", "world"]);
});

// ── Tolerant tool-arg JSON ────────────────────────────────────────────────────

Deno.test("repairJson closes a truncated tool-call payload", () => {
  assertEquals(JSON.parse(repairJson('{"path":"a.ts"')), { path: "a.ts" });
  assertEquals(JSON.parse(repairJson('{"path":"a.t')), { path: "a.t" });
  assertEquals(JSON.parse(repairJson('{"a":[1,2')), { a: [1, 2] });
  assertEquals(JSON.parse(repairJson('{"a":1,')), { a: 1 });
});

// ── Client: streaming, retries, accumulation ──────────────────────────────────

Deno.test("client streams a scripted reply end to end", async (t) => {
  const { llm } = client([{ parts: [{ kind: "text", text: "Hello there" }] }]);
  const events = await collect(llm.stream({ model: MODEL, messages: [] }));
  await assertSnapshot(t, summarize(events));
});

Deno.test("complete() rebuilds the assistant message including tool calls", async () => {
  const { llm } = client([{
    parts: [
      { kind: "reasoning", text: "Think.", signature: "sig" },
      { kind: "text", text: "Reading." },
      { kind: "tool-call", toolName: "read", args: { path: "a.ts" }, toolCallId: "c1" },
    ],
  }]);

  const response = await llm.complete({ model: MODEL, messages: [] });
  assertEquals(response.finishReason, "tool-calls");
  assertEquals(response.message.role, "assistant");
  assertEquals(response.message.content.map((p) => p.type), ["reasoning", "text", "tool-call"]);
  assertEquals(response.message.content[2], {
    type: "tool-call",
    toolCallId: "c1",
    toolName: "read",
    args: { path: "a.ts" },
  });
});

Deno.test("retries transient failures with exponential backoff, then succeeds", async () => {
  const { llm, provider, slept } = client([
    { parts: [{ kind: "throw", error: new AiError("E_OVERLOADED", "busy") }] },
    { parts: [{ kind: "throw", error: new AiError("E_OVERLOADED", "busy") }] },
    { parts: [{ kind: "text", text: "recovered" }] },
  ]);

  const events = await collect(llm.stream({ model: MODEL, messages: [] }));
  assertEquals(provider.attempts, 3);
  assertEquals(slept.length, 2);
  assert(slept[0]! >= 1000 && slept[0]! < 1300, `first backoff ${slept[0]}`);
  assert(slept[1]! >= 2000 && slept[1]! < 2600, `second backoff ${slept[1]}`);
  assert(events.some((e) => e.type === "text-delta" && e.delta.includes("recovered")));
});

Deno.test("gives up after four attempts", async () => {
  const { llm, provider } = client([
    { parts: [{ kind: "throw", error: new AiError("E_RATE_LIMIT", "slow down") }] },
  ]);
  await assertRejects(
    () => collect(llm.stream({ model: MODEL, messages: [] })),
    AiError,
    "slow down",
  );
  assertEquals(provider.attempts, 4);
});

Deno.test("honors retry-after over the backoff schedule", async () => {
  const { llm, slept } = client([
    {
      parts: [{
        kind: "throw",
        error: new AiError("E_RATE_LIMIT", "slow", { retryAfterMs: 30_000 }),
      }],
    },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  await collect(llm.stream({ model: MODEL, messages: [] }));
  assertEquals(slept[0], 30_000);
});

Deno.test("never retries once content has been emitted", async () => {
  const { llm, provider } = client([{
    parts: [
      { kind: "text", text: "partial" },
      { kind: "error", error: new AiError("E_OVERLOADED", "died mid-stream") },
    ],
  }]);
  const events = await collect(llm.stream({ model: MODEL, messages: [] }));
  assertEquals(provider.attempts, 1);
  assertEquals(events.at(-1)?.type, "error");
});

Deno.test("does not retry non-retryable errors", async () => {
  const { llm, provider } = client([
    { parts: [{ kind: "throw", error: new AiError("E_AUTH", "bad key") }] },
  ]);
  await assertRejects(
    () => collect(llm.stream({ model: MODEL, messages: [] })),
    AiError,
    "bad key",
  );
  assertEquals(provider.attempts, 1);
});

Deno.test("aborts pass through immediately", async () => {
  const { llm, provider } = client([
    { parts: [{ kind: "throw", error: new AiError("E_ABORTED", "user stopped") }] },
  ]);
  await assertRejects(
    () => collect(llm.stream({ model: MODEL, messages: [] })),
    AiError,
    "user stopped",
  );
  assertEquals(provider.attempts, 1);
});

Deno.test("an unregistered provider fails with an actionable message", async () => {
  const { llm } = client();
  await assertRejects(
    () => collect(llm.stream({ model: { provider: "nope", model: "x" }, messages: [] })),
    AiError,
    'no provider registered for "nope"',
  );
});

Deno.test("provider registration is revertible", () => {
  const llm = new LlmClient();
  const dispose = llm.registerProvider(new MockProvider());
  assert(llm.hasProvider("mock"));
  dispose();
  assertEquals(llm.hasProvider("mock"), false);
});

Deno.test("the mock provider records request shape for higher-layer tests", async () => {
  const { llm, provider } = client([{ parts: [{ kind: "text", text: "hi" }] }]);
  await llm.complete({
    model: MODEL,
    messages: [{ role: "user", content: [{ type: "text", text: "yo" }] }],
    tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
  });
  assertEquals(provider.requests.length, 1);
  assertEquals(provider.requests[0]?.tools?.[0]?.name, "read");
});

// ── Availability (§5.2) ───────────────────────────────────────────────────────

const TWO_PROVIDERS = `version: 1
providers:
  anthropic:
    displayName: Anthropic
    baseUrl: https://api.anthropic.com
    models:
      - model: claude-sonnet-5
        displayName: Claude Sonnet 5
        contextWindow: 200000
        maxOutputTokens: 64000
        supports: { tools: true, images: true, reasoning: true, promptCaching: true }
  openai:
    displayName: OpenAI
    baseUrl: https://api.openai.com
    models:
      - model: gpt-5
        displayName: GPT-5
        contextWindow: 400000
        maxOutputTokens: 128000
        supports: { tools: true, images: true, reasoning: true, promptCaching: false }
`;

Deno.test("only models from configured providers are offered", () => {
  const catalog = Catalog.fromYaml(TWO_PROVIDERS);
  assertEquals(catalog.list().length, 2);

  const offered = availableModels(catalog, { credentials: ["anthropic"] });
  assertEquals(offered.map((model) => model.ref.model), ["claude-sonnet-5"]);
});

Deno.test("a custom endpoint counts as configured even with no key", () => {
  // Ollama and LM Studio take no key at all; defining one *is* configuring it.
  const configured = configuredProviders({ credentials: [], compat: [{ id: "ollama" }] });
  assertEquals([...configured], ["ollama"]);
});

Deno.test("a provider registered in code counts, a keyless built-in does not", () => {
  // The three built-ins are registered whether or not a key exists, so that a
  // missing key fails with an actionable message — registration alone therefore
  // cannot mean "ready". Anything else registered came from code and is ready.
  const configured = configuredProviders({
    credentials: [],
    registered: ["anthropic", "openai", "google", "mock", "my-extension"],
  });
  assertEquals([...configured].sort(), ["mock", "my-extension"]);
});

Deno.test("a built-in becomes configured the moment it has a key", () => {
  const configured = configuredProviders({
    credentials: ["anthropic"],
    registered: ["anthropic", "openai"],
  });
  assertEquals([...configured], ["anthropic"]);
});

Deno.test("nothing configured offers nothing, rather than the whole catalogue", () => {
  assertEquals(availableModels(Catalog.fromYaml(TWO_PROVIDERS), { credentials: [] }), []);
});

// ── Cost math (§5.2) ──────────────────────────────────────────────────────────

function pricedModel(pricing: ModelInfo["pricing"]): ModelInfo {
  return {
    ref: { provider: "p", model: "m" },
    displayName: "m",
    contextWindow: 100_000,
    maxOutputTokens: 8_192,
    supports: { tools: true, images: false, reasoning: false, promptCaching: true },
    pricing,
  };
}

function tokenUsage(patch: Partial<Usage> = {}): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...patch,
  };
}

Deno.test("each token class bills at its own rate, and the total is their sum", () => {
  const cost = computeCost(
    tokenUsage({
      inputTokens: 1_000_000,
      cachedInputTokens: 2_000_000,
      cacheWriteTokens: 500_000,
      outputTokens: 100_000,
    }),
    pricedModel({
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheReadPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    }),
  );

  assertEquals(cost.input, 3); // 1M at $3
  assertEquals(cost.cacheRead, 0.6); // 2M at $0.30
  assertEquals(cost.cacheWrite, 1.875); // 0.5M at $3.75
  assertEquals(cost.output, 1.5); // 0.1M at $15
  assertEquals(cost.total, 3 + 0.6 + 1.875 + 1.5);
});

Deno.test("cached tokens are additional to input, never double-counted", () => {
  // Every provider reports `inputTokens` as the *uncached* remainder: Anthropic
  // natively, and the others by subtracting before the usage reaches here. So a
  // cache hit is strictly cheaper than the same prompt uncached.
  const pricing = pricedModel({ inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 });
  const uncached = computeCost(tokenUsage({ inputTokens: 1_000_000 }), pricing);
  const halfCached = computeCost(
    tokenUsage({ inputTokens: 500_000, cachedInputTokens: 500_000 }),
    pricing,
  );

  assertEquals(uncached.total, 3);
  assertEquals(halfCached.total, 1.5 + 0.15);
  assert(halfCached.total < uncached.total, "a cache hit must cost less");
});

Deno.test("a missing cache rate bills at the input rate, never at zero", () => {
  // Understating spend is the dangerous direction; the catalogue simply has not
  // stated a discount.
  const cost = computeCost(
    tokenUsage({ cachedInputTokens: 1_000_000, cacheWriteTokens: 1_000_000 }),
    pricedModel({ inputPerMTok: 2, outputPerMTok: 8 }),
  );
  assertEquals(cost.cacheRead, 2);
  assertEquals(cost.cacheWrite, 2);
  assertEquals(cost.total, 4);
});

Deno.test("reasoning tokens are already inside the output count", () => {
  // Providers include them in `outputTokens`; adding them again would inflate.
  const withReasoning = computeCost(
    tokenUsage({ outputTokens: 1_000_000, reasoningTokens: 900_000 }),
    pricedModel({ inputPerMTok: 1, outputPerMTok: 10 }),
  );
  assertEquals(withReasoning.total, 10);
});

Deno.test("an unpriced model reports unknown rather than free", () => {
  const cost = computeCost(tokenUsage({ inputTokens: 5_000_000 }), pricedModel(undefined));
  assertEquals(cost.total, 0);
  assertEquals(cost.costUnknown, true);
});

Deno.test("negative or absent counts cannot produce a negative bill", () => {
  const cost = computeCost(
    tokenUsage({ inputTokens: -100, outputTokens: 1_000 }),
    pricedModel({ inputPerMTok: 3, outputPerMTok: 15 }),
  );
  assertEquals(cost.input, 0);
  assert(cost.total > 0);
});

// ── Tool-call identity (§5.4) ─────────────────────────────────────────────────

Deno.test("a tool call id arriving late is corrected on the assembled message", async () => {
  // OpenAI-compatible servers may name a call in a later chunk than the one
  // that opens it, so the provider starts the block with a placeholder.
  const provider = {
    id: "late",
    // deno-lint-ignore require-await
    async *stream(): AsyncGenerator<StreamEvent> {
      yield { type: "start", model: { provider: "late", model: "m" } };
      yield { type: "tool-call-start", id: "0", toolCallId: "call_0", toolName: "search" };
      yield { type: "tool-call-delta", id: "0", argsTextDelta: '{"q":"x"}' };
      yield {
        type: "tool-call-end",
        id: "0",
        toolCallId: "call_realid",
        args: { q: "x" },
      };
      yield {
        type: "finish",
        finishReason: "tool-calls",
        usage: ZERO_USAGE,
        cost: { ...ZERO_COST },
      };
    },
  };

  const llm = new LlmClient({ catalog: Catalog.fromYaml(MOCK_CATALOG_YAML) });
  llm.registerProvider(provider as never);

  const response = await llm.complete({
    model: { provider: "late", model: "m" },
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });

  const part = response.message.content.find((p) => p.type === "tool-call");
  assert(part?.type === "tool-call");
  // The placeholder must not survive: the next request would reference a call
  // the server never issued.
  assertEquals(part.toolCallId, "call_realid");
});
