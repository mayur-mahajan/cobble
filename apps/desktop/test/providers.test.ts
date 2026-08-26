/**
 * Custom provider editor (PLAN.md §13.1).
 *
 * A self-hosted endpoint publishes no catalogue, so everything Cobble knows
 * about its models is what the person typed. The conversion and its validation
 * are pure, and wrong pricing is the kind of error that shows up as a confident
 * wrong number on the cost line — so both are tested directly.
 */

import { assert, assertEquals } from "@std/assert";
import {
  type Draft,
  fromEndpoint,
  type ModelDraft,
  toModelInfo,
  validateDraft,
} from "../ui/components/settings/ProvidersTab.tsx";

function model(patch: Partial<ModelDraft> = {}): ModelDraft {
  return {
    model: "llama3.1",
    contextWindow: "128000",
    maxOutputTokens: "8192",
    inputPerMTok: "",
    cacheReadPerMTok: "",
    outputPerMTok: "",
    ...patch,
  };
}

function draft(patch: Partial<Draft> = {}): Draft {
  return {
    id: "ollama",
    baseUrl: "http://localhost:11434/v1",
    apiKey: "",
    models: [model()],
    ...patch,
  };
}

// ── Validation ────────────────────────────────────────────────────────────────

Deno.test("a complete draft passes", () => {
  assertEquals(validateDraft(draft(), []), undefined);
});

Deno.test("the name must be usable as a provider id", () => {
  assert(validateDraft(draft({ id: "" }), [])?.includes("needs a name"));
  assert(validateDraft(draft({ id: "My Server" }), [])?.includes("lowercase"));
  assert(validateDraft(draft({ id: "openai" }), [])?.includes("built-in"));
});

Deno.test("a name already in use is rejected, but keeping your own is not", () => {
  assert(validateDraft(draft({ id: "ollama" }), ["ollama"])?.includes("already configured"));
  // Editing `ollama` and leaving the name alone must not collide with itself.
  assertEquals(validateDraft(draft({ id: "ollama", original: "ollama" }), ["ollama"]), undefined);
  // A rename onto a free name is fine.
  assertEquals(validateDraft(draft({ id: "local", original: "ollama" }), ["ollama"]), undefined);
});

Deno.test("the base URL must be an http endpoint", () => {
  assert(validateDraft(draft({ baseUrl: "" }), [])?.includes("required"));
  assert(validateDraft(draft({ baseUrl: "not a url" }), [])?.includes("valid URL"));
  assert(validateDraft(draft({ baseUrl: "ftp://host/v1" }), [])?.includes("http"));
});

Deno.test("at least one named model is required", () => {
  assert(validateDraft(draft({ models: [model({ model: "  " })] }), [])?.includes("at least one"));
});

Deno.test("token counts and prices must be numbers that make sense", () => {
  assert(
    validateDraft(draft({ models: [model({ contextWindow: "lots" })] }), [])?.includes("context"),
  );
  assert(
    validateDraft(draft({ models: [model({ maxOutputTokens: "0" })] }), [])?.includes("output"),
  );
  // Output cannot exceed the window it has to fit inside.
  assert(
    validateDraft(
      draft({ models: [model({ contextWindow: "4096", maxOutputTokens: "8192" })] }),
      [],
    )
      ?.includes("cannot output more"),
  );
  assert(
    validateDraft(draft({ models: [model({ inputPerMTok: "free" })] }), [])?.includes(
      "not a number",
    ),
  );
});

// ── Conversion ────────────────────────────────────────────────────────────────

Deno.test("a priced model carries its pricing", () => {
  const info = toModelInfo("ollama", model({ inputPerMTok: "0.2", outputPerMTok: "0.8" }));
  assertEquals(info.ref, { provider: "ollama", model: "llama3.1" });
  assertEquals(info.contextWindow, 128_000);
  assertEquals(info.maxOutputTokens, 8_192);
  assertEquals(info.pricing, { inputPerMTok: 0.2, outputPerMTok: 0.8 });
});

Deno.test("blank pricing stays unknown rather than becoming free", () => {
  // Zero would report a paid endpoint as costing nothing, with confidence.
  assertEquals(toModelInfo("ollama", model()).pricing, undefined);
});

Deno.test("a half-priced model keeps the half it was given", () => {
  const info = toModelInfo("ollama", model({ inputPerMTok: "1.5" }));
  assertEquals(info.pricing, { inputPerMTok: 1.5, outputPerMTok: 0 });
});

Deno.test("an endpoint round-trips into the editor and back", () => {
  const stored = {
    id: "ollama",
    baseUrl: "http://localhost:11434/v1",
    models: [{
      ref: { provider: "ollama", model: "llama3.1" },
      displayName: "llama3.1",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supports: { tools: true, images: false, reasoning: false, promptCaching: false },
      pricing: { inputPerMTok: 0.1, outputPerMTok: 0.3 },
    }],
  };

  const editable = fromEndpoint(stored);
  assertEquals(editable.original, "ollama");
  // The stored secret is never handed back to the form.
  assertEquals(editable.apiKey, "");
  assertEquals(editable.models[0]!.contextWindow, "32768");
  assertEquals(editable.models[0]!.maxOutputTokens, "4096");
  assertEquals(editable.models[0]!.inputPerMTok, "0.1");

  const back = toModelInfo("ollama", editable.models[0]!);
  assertEquals(back.contextWindow, 32_768);
  assertEquals(back.maxOutputTokens, 4_096);
  assertEquals(back.pricing, { inputPerMTok: 0.1, outputPerMTok: 0.3 });
});

Deno.test("an endpoint with no models still opens with an empty row to fill", () => {
  const editable = fromEndpoint({ id: "x", baseUrl: "http://x/v1", models: [] });
  assertEquals(editable.models.length, 1);
  assertEquals(editable.models[0]!.model, "");
});

// ── Cached-input pricing ──────────────────────────────────────────────────────

Deno.test("a stated cache rate is carried, and marks the model as caching", () => {
  const info = toModelInfo(
    "ollama",
    model({ inputPerMTok: "1", cacheReadPerMTok: "0.1", outputPerMTok: "3" }),
  );
  assertEquals(info.pricing, { inputPerMTok: 1, outputPerMTok: 3, cacheReadPerMTok: 0.1 });
  assertEquals(info.supports.promptCaching, true);
});

Deno.test("no cache rate leaves it unstated rather than zero", () => {
  // `computeCost` then bills cached tokens at the full input rate: a blank
  // field must never be read as "these tokens are free".
  const info = toModelInfo("ollama", model({ inputPerMTok: "1", outputPerMTok: "3" }));
  assertEquals(info.pricing, { inputPerMTok: 1, outputPerMTok: 3 });
  assertEquals(info.supports.promptCaching, false);
});

Deno.test("a cache rate alone is enough to count as priced", () => {
  const info = toModelInfo("ollama", model({ cacheReadPerMTok: "0.05" }));
  assertEquals(info.pricing, { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0.05 });
});

Deno.test("a bad cache rate is rejected with the others", () => {
  assert(
    validateDraft(draft({ models: [model({ cacheReadPerMTok: "cheap" })] }), [])
      ?.includes("not a number"),
  );
});
