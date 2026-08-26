/** Fixture + request-shape tests for all four providers (PLAN.md §5.7). */

import { assert, assertEquals } from "@std/assert";
import { assertSnapshot } from "@std/testing/snapshot";
import { anthropic, buildAnthropicBody } from "../providers/anthropic/mod.ts";
import { buildOpenAiBody, openai, strictSchema } from "../providers/openai/mod.ts";
import { buildGoogleBody, geminiSchema, google } from "../providers/google/mod.ts";
import { buildCompatBody, openaiCompat } from "../providers/openai-compat/mod.ts";
import { Catalog } from "../src/catalog.ts";
import { setFetch } from "../src/http.ts";
import type { ModelInfo, ProviderEnv, StreamEvent } from "../src/types.ts";
import {
  canonicalRequest,
  collect,
  fixtureFetch,
  MOCK_MODEL_INFO,
  readFixture,
  summarize,
} from "./helpers.ts";

const catalog = await Catalog.load();

function envFor(provider: string, model: string): ProviderEnv {
  return { apiKey: "test-key", modelInfo: catalog.get({ provider, model }) };
}

// ── Anthropic ─────────────────────────────────────────────────────────────────

Deno.test("anthropic: text stream with cache usage", async (t) => {
  const fx = fixtureFetch(await readFixture("anthropic", "text"));
  try {
    const events = await collect(anthropic.stream(
      { model: { provider: "anthropic", model: "claude-sonnet-5" }, messages: [] },
      envFor("anthropic", "claude-sonnet-5"),
    ));
    await assertSnapshot(t, summarize(events));
  } finally {
    fx.restore();
  }
});

Deno.test("anthropic: thinking + parallel tool calls", async (t) => {
  const fx = fixtureFetch(await readFixture("anthropic", "thinking-and-tools"));
  try {
    const events = await collect(anthropic.stream(
      { model: { provider: "anthropic", model: "claude-sonnet-5" }, messages: [] },
      envFor("anthropic", "claude-sonnet-5"),
    ));
    await assertSnapshot(t, summarize(events));
  } finally {
    fx.restore();
  }
});

Deno.test("anthropic: error mid-stream surfaces as an error event", async () => {
  const fx = fixtureFetch(await readFixture("anthropic", "error-mid-stream"));
  try {
    const events = await collect(anthropic.stream(
      { model: { provider: "anthropic", model: "claude-sonnet-5" }, messages: [] },
      envFor("anthropic", "claude-sonnet-5"),
    ));
    const last = events.at(-1);
    assertEquals(last?.type, "error");
    assert(last?.type === "error" && last.error.code === "E_OVERLOADED");
    // Partial text before the error is preserved.
    assert(events.some((e) => e.type === "text-delta"));
  } finally {
    fx.restore();
  }
});

Deno.test("anthropic: request shape pins caching, thinking, and tool round-trip", async (t) => {
  const req = canonicalRequest({ provider: "anthropic", model: "claude-sonnet-5" });
  const body = buildAnthropicBody(req, catalog.get(req.model));
  await assertSnapshot(t, body);
});

Deno.test("anthropic: pre-4.6 models use the budget_tokens dialect", () => {
  const req = canonicalRequest({ provider: "anthropic", model: "claude-haiku-4-5" });
  const body = buildAnthropicBody(req, catalog.get(req.model));
  assertEquals(body.thinking.type, "enabled");
  assertEquals(body.thinking.budget_tokens, 3072);
  assertEquals(body.output_config, undefined);
});

Deno.test("anthropic: cache breakpoints can be disabled", () => {
  const req = canonicalRequest({ provider: "anthropic", model: "claude-sonnet-5" });
  req.providerOptions = { anthropic: { cache: "off" } };
  const body = buildAnthropicBody(req, catalog.get(req.model));
  const json = JSON.stringify(body);
  assertEquals(json.includes("cache_control"), false);
});

// ── OpenAI ────────────────────────────────────────────────────────────────────

Deno.test("openai: reasoning, text, and a function call", async (t) => {
  const fx = fixtureFetch(await readFixture("openai", "text-and-tool"));
  try {
    const events = await collect(openai.stream(
      { model: { provider: "openai", model: "gpt-5.4" }, messages: [] },
      envFor("openai", "gpt-5.4"),
    ));
    await assertSnapshot(t, summarize(events));
  } finally {
    fx.restore();
  }
});

Deno.test("openai: request shape pins strict schemas and encrypted reasoning", async (t) => {
  const req = canonicalRequest({ provider: "openai", model: "gpt-5.4" });
  const body = buildOpenAiBody(req, catalog.get(req.model));
  await assertSnapshot(t, body);
});

Deno.test("openai: strictSchema closes nested objects", () => {
  const out = strictSchema({
    type: "object",
    properties: {
      outer: { type: "object", properties: { inner: { type: "string" } } },
      list: { type: "array", items: { type: "object", properties: { a: { type: "number" } } } },
    },
    required: ["outer"],
  });
  assertEquals(out.additionalProperties, false);
  assertEquals(out.required, ["outer", "list"]);
  const props = out.properties as Record<string, Record<string, unknown>>;
  assertEquals(props.outer!.additionalProperties, false);
  const items = (props.list!.items) as Record<string, unknown>;
  assertEquals(items.additionalProperties, false);
});

// ── Google ────────────────────────────────────────────────────────────────────

Deno.test("google: thought parts, text, and a whole function call", async (t) => {
  const fx = fixtureFetch(await readFixture("google", "text-and-tool"));
  try {
    const events = await collect(google.stream(
      { model: { provider: "google", model: "gemini-3.5-flash" }, messages: [] },
      envFor("google", "gemini-3.5-flash"),
    ));
    // Tool-call ids embed a ULID; normalise before snapshotting.
    const lines = summarize(events).map((l) =>
      l.replace(/#read_\d+_[0-9A-HJKMNP-TV-Z]+/, "#read_0_ULID")
    );
    await assertSnapshot(t, lines);
  } finally {
    fx.restore();
  }
});

Deno.test("google: request shape pins thinkingConfig and schema scrubbing", async (t) => {
  const req = canonicalRequest({ provider: "google", model: "gemini-3.5-flash" });
  const body = buildGoogleBody(req, catalog.get(req.model));
  await assertSnapshot(t, body);
});

Deno.test("google: schema scrubbing removes unsupported keywords", () => {
  const out = geminiSchema({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    properties: { a: { type: "string", const: "x" } },
  });
  assertEquals(out.$schema, undefined);
  assertEquals(out.additionalProperties, undefined);
  const props = out.properties as Record<string, Record<string, unknown>>;
  assertEquals(props.a!.const, undefined);
});

// ── OpenAI-compatible ─────────────────────────────────────────────────────────

const compatModel: ModelInfo = {
  ...MOCK_MODEL_INFO,
  ref: { provider: "ollama", model: "llama-3" },
};

Deno.test("compat: reasoning channel, text, and a streamed tool call", async (t) => {
  const fx = fixtureFetch(await readFixture("compat", "text-and-tool"));
  try {
    const provider = openaiCompat({ id: "ollama", baseUrl: "http://localhost:11434/v1" });
    const events = await collect(provider.stream(
      { model: { provider: "ollama", model: "llama-3" }, messages: [] },
      { modelInfo: compatModel },
    ));
    await assertSnapshot(t, summarize(events));
    assertEquals(fx.captured[0]?.url, "http://localhost:11434/v1/chat/completions");
  } finally {
    fx.restore();
  }
});

Deno.test("compat: request shape", async (t) => {
  const req = canonicalRequest({ provider: "ollama", model: "llama-3" });
  await assertSnapshot(t, buildCompatBody(req, compatModel));
});

Deno.test("compat: missing usage reports costUnknown", async () => {
  const fx = fixtureFetch(
    'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
  try {
    const provider = openaiCompat({ id: "lmstudio", baseUrl: "http://localhost:1234/v1" });
    const events = await collect(provider.stream(
      { model: { provider: "lmstudio", model: "local" }, messages: [] },
      {},
    ));
    const finish = events.at(-1);
    assert(finish?.type === "finish");
    assertEquals(finish.cost.costUnknown, true);
    assertEquals(finish.cost.total, 0);
  } finally {
    fx.restore();
  }
});

// ── HTTP error mapping ────────────────────────────────────────────────────────

Deno.test("http errors map to AiError codes", async () => {
  for (
    const [status, code] of [[401, "E_AUTH"], [429, "E_RATE_LIMIT"], [529, "E_OVERLOADED"]] as const
  ) {
    const fx = fixtureFetch("", status);
    try {
      await collect(anthropic.stream(
        { model: { provider: "anthropic", model: "claude-sonnet-5" }, messages: [] },
        envFor("anthropic", "claude-sonnet-5"),
      ));
      throw new Error(`expected ${status} to throw`);
    } catch (error) {
      assertEquals((error as { code: string }).code, code);
    } finally {
      fx.restore();
    }
  }
});

Deno.test("compat: a tool call named in a later chunk keeps the server's id", async () => {
  // Some OpenAI-compatible servers open the call in one chunk and name it in
  // the next. The provider starts with a placeholder, and the *end* event must
  // carry the real id — otherwise the next request refers to a call the server
  // never issued.
  const chunks = [
    `data: {"choices":[{"delta":{"tool_calls":[{"index":0,` +
    `"function":{"name":"search","arguments":""}}]}}]}`,
    `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_srv123",` +
    `"function":{"arguments":"{\\"q\\":\\"x\\"}"}}]}}]}`,
    `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}`,
    `data: [DONE]`,
  ].join("\n\n") + "\n\n";

  const restore = setFetch(() =>
    Promise.resolve(
      new Response(chunks, { headers: { "content-type": "text/event-stream" } }),
    )
  );
  try {
    const provider = openaiCompat({ id: "ollama", baseUrl: "http://localhost:11434/v1" });
    const events: StreamEvent[] = [];
    for await (
      const event of provider.stream(
        {
          model: { provider: "ollama", model: "m" },
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
        { modelInfo: compatModel },
      )
    ) {
      events.push(event);
    }

    const end = events.find((e) => e.type === "tool-call-end");
    assert(end?.type === "tool-call-end");
    assertEquals(end.toolCallId, "call_srv123");
    assertEquals(end.args, { q: "x" });
  } finally {
    restore();
  }
});
