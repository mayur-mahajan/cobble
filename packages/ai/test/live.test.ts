/**
 * Live provider smoke tests (PLAN.md §5.7) — excluded from CI.
 *
 * Run with real keys:
 *   COBBLE_LIVE_TEST=1 ANTHROPIC_API_KEY=… deno test -A packages/ai/test/live.test.ts
 */

import { assert } from "@std/assert";
import { Catalog } from "../src/catalog.ts";
import { LlmClient } from "../src/client.ts";
import { anthropic } from "../providers/anthropic/mod.ts";
import { openai } from "../providers/openai/mod.ts";
import { google } from "../providers/google/mod.ts";
import type { ModelRef, Provider } from "../src/types.ts";

const enabled = Deno.env.get("COBBLE_LIVE_TEST") === "1";

const cases: Array<{ provider: Provider; envVar: string; model: ModelRef }> = [
  {
    provider: anthropic,
    envVar: "ANTHROPIC_API_KEY",
    model: { provider: "anthropic", model: "claude-sonnet-5" },
  },
  {
    provider: openai,
    envVar: "OPENAI_API_KEY",
    model: { provider: "openai", model: "gpt-5.4-mini" },
  },
  {
    provider: google,
    envVar: "GOOGLE_API_KEY",
    model: { provider: "google", model: "gemini-3.5-flash" },
  },
];

for (const { provider, envVar, model } of cases) {
  Deno.test({
    name: `live: ${provider.id} answers a one-word question`,
    ignore: !enabled || !Deno.env.get(envVar),
    fn: async () => {
      const llm = new LlmClient({ catalog: await Catalog.load() });
      llm.registerProvider(provider, { apiKey: Deno.env.get(envVar)! });

      const response = await llm.complete({
        model,
        messages: [{
          role: "user",
          content: [{ type: "text", text: "Reply with exactly one word: ready" }],
        }],
        maxOutputTokens: 2048,
      });

      const text = response.message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("");
      assert(text.toLowerCase().includes("ready"), `unexpected reply: ${text}`);
      assert(response.usage.inputTokens > 0, "expected input token usage");
    },
  });
}
