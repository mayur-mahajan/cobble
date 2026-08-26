/**
 * Model catalog and cost math (PLAN.md §5.2).
 *
 * The seed catalog is data — `catalog/models.yaml` — so adding a model or
 * correcting a price never touches TypeScript. A user override may live at
 * `$COBBLE_HOME/models.yaml` and is merged over the seed by `provider/model`.
 */

import { parse as parseYaml } from "@std/yaml";
import { z } from "zod";
import {
  type Cost,
  type ModelInfo,
  type ModelRef,
  type ThinkingStyle,
  type Usage,
  ZERO_COST,
} from "./types.ts";

const PricingSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

const SupportsSchema = z.object({
  tools: z.boolean().default(true),
  images: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  promptCaching: z.boolean().default(false),
});

const ModelEntrySchema = z.object({
  model: z.string().min(1),
  displayName: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  thinkingStyle: z.enum(["adaptive", "budget", "effort", "none"]).optional(),
  pricing: PricingSchema.optional(),
  supports: SupportsSchema.default({
    tools: true,
    images: false,
    reasoning: false,
    promptCaching: false,
  }),
});

const ProviderEntrySchema = z.object({
  displayName: z.string().min(1),
  baseUrl: z.string().optional(),
  models: z.array(ModelEntrySchema).default([]),
});

export const CatalogFileSchema = z.object({
  version: z.literal(1),
  providers: z.record(z.string(), ProviderEntrySchema),
});

export type CatalogFile = z.infer<typeof CatalogFileSchema>;

export interface ProviderCatalogInfo {
  id: string;
  displayName: string;
  baseUrl?: string;
}

function toModelInfo(providerId: string, entry: z.infer<typeof ModelEntrySchema>): ModelInfo {
  return {
    ref: { provider: providerId, model: entry.model },
    displayName: entry.displayName,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    pricing: entry.pricing,
    supports: entry.supports,
    thinkingStyle: entry.thinkingStyle,
  };
}

export function key(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}

/** Parse catalog YAML text into `ModelInfo`s keyed by `provider/model`. */
export function parseCatalog(text: string): {
  models: Map<string, ModelInfo>;
  providers: Map<string, ProviderCatalogInfo>;
} {
  const raw = CatalogFileSchema.parse(parseYaml(text));
  const models = new Map<string, ModelInfo>();
  const providers = new Map<string, ProviderCatalogInfo>();

  for (const [providerId, entry] of Object.entries(raw.providers)) {
    providers.set(providerId, {
      id: providerId,
      displayName: entry.displayName,
      baseUrl: entry.baseUrl,
    });
    for (const model of entry.models) {
      const info = toModelInfo(providerId, model);
      models.set(key(info.ref), info);
    }
  }
  return { models, providers };
}

export class Catalog {
  private models = new Map<string, ModelInfo>();
  private providers = new Map<string, ProviderCatalogInfo>();

  /** Load the shipped seed catalog plus an optional user override file. */
  static async load(overridePath?: string): Promise<Catalog> {
    const catalog = new Catalog();
    const seedUrl = new URL("../catalog/models.yaml", import.meta.url);
    catalog.merge(parseCatalog(await readUrl(seedUrl)));

    if (overridePath) {
      try {
        catalog.merge(parseCatalog(await Deno.readTextFile(overridePath)));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    return catalog;
  }

  /** Build from YAML text directly (tests, embedded builds). */
  static fromYaml(text: string): Catalog {
    const catalog = new Catalog();
    catalog.merge(parseCatalog(text));
    return catalog;
  }

  private merge(
    parsed: { models: Map<string, ModelInfo>; providers: Map<string, ProviderCatalogInfo> },
  ): void {
    for (const [k, v] of parsed.providers) this.providers.set(k, v);
    for (const [k, v] of parsed.models) this.models.set(k, v);
  }

  /** Merge a provider's live `models()` result over the seed entries. */
  upsert(models: ModelInfo[]): void {
    for (const info of models) {
      const existing = this.models.get(key(info.ref));
      this.models.set(key(info.ref), existing ? { ...existing, ...info } : info);
    }
  }

  get(ref: ModelRef): ModelInfo | undefined {
    return this.models.get(key(ref));
  }

  list(providerId?: string): ModelInfo[] {
    const all = [...this.models.values()];
    return providerId ? all.filter((m) => m.ref.provider === providerId) : all;
  }

  listProviders(): ProviderCatalogInfo[] {
    return [...this.providers.values()];
  }

  providerInfo(id: string): ProviderCatalogInfo | undefined {
    return this.providers.get(id);
  }

  /** Reasoning dialect for a model; `none` when the catalog has no entry. */
  thinkingStyle(ref: ModelRef): ThinkingStyle {
    return this.get(ref)?.thinkingStyle ?? "none";
  }

  contextWindow(ref: ModelRef): number | undefined {
    return this.get(ref)?.contextWindow;
  }

  /** Refresh from live provider listings; failures are reported, not thrown. */
  async refresh(
    providers: Array<{ id: string; models(): Promise<ModelInfo[]> }>,
    onError: (id: string, error: unknown) => void = () => {},
  ): Promise<void> {
    await Promise.all(providers.map(async (p) => {
      try {
        this.upsert(await p.models());
      } catch (error) {
        onError(p.id, error);
      }
    }));
  }

  cost(usage: Usage, ref: ModelRef): Cost {
    return computeCost(usage, this.get(ref));
  }
}

async function readUrl(url: URL): Promise<string> {
  if (url.protocol === "file:") return await Deno.readTextFile(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`failed to read catalog at ${url}: ${res.status}`);
  return await res.text();
}

/**
 * Cost math (§5.2): cached input bills at the cache-read rate, cache writes at
 * the write rate, and only the remainder at the full input rate.
 */
export function computeCost(usage: Usage, info: ModelInfo | undefined): Cost {
  const pricing = info?.pricing;
  if (!pricing) return { ...ZERO_COST, costUnknown: true };

  const perMTok = (tokens: number, rate: number) => (Math.max(0, tokens) / 1_000_000) * rate;

  // `inputTokens` is the uncached remainder: Anthropic reports the three counts
  // separately, and the OpenAI, Google, and compat providers subtract the cached
  // portion from the prompt total before it reaches here. Adding them is
  // therefore correct and never double-counts.
  const input = perMTok(usage.inputTokens, pricing.inputPerMTok);

  // A missing cache rate means the catalogue does not state a discount, not that
  // those tokens are free. Falling back to the full input rate can overstate a
  // little; billing zero understates without limit, and a spend figure that
  // reads low is the more dangerous error.
  const cacheRead = perMTok(
    usage.cachedInputTokens,
    pricing.cacheReadPerMTok ?? pricing.inputPerMTok,
  );
  const cacheWrite = perMTok(
    usage.cacheWriteTokens,
    pricing.cacheWritePerMTok ?? pricing.inputPerMTok,
  );
  // Reasoning tokens are billed as output by every provider we support.
  const output = perMTok(usage.outputTokens, pricing.outputPerMTok);

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

export function addCost(a: Cost, b: Cost): Cost {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
    costUnknown: a.costUnknown || b.costUnknown ? true : undefined,
  };
}

/**
 * Models the person can actually reach right now (§5.2).
 *
 * A catalogue of every model any provider has ever shipped is a reference, not
 * a menu. Offering `claude-opus-5` to someone who has only pasted an OpenAI key
 * produces a turn that fails with an auth error — so the pickers are filtered to
 * providers that are actually configured, and this is the single definition of
 * that word.
 */
export function availableModels(catalog: Catalog, options: ConfiguredOptions): ModelInfo[] {
  const configured = configuredProviders(options);
  return catalog.list().filter((model) => configured.has(model.ref.provider));
}

export interface ConfiguredOptions {
  /** Provider ids that have a stored secret. */
  credentials: readonly string[];
  /** OpenAI-compatible endpoints from settings. */
  compat?: readonly { id: string }[];
  /** Provider ids currently registered with the client. */
  registered?: readonly string[];
}

/**
 * The built-ins are registered whether or not a key exists, so that a missing
 * key fails with an actionable message instead of "no provider". They therefore
 * cannot be counted as configured on registration alone.
 */
const NEEDS_KEY = new Set(["anthropic", "openai", "google"]);

/** Which providers can actually run a turn right now. */
export function configuredProviders(options: ConfiguredOptions): Set<string> {
  const ids = new Set(options.credentials);

  // A self-hosted endpoint (Ollama, LM Studio, vLLM) often needs no key at all;
  // defining it *is* the configuration.
  for (const endpoint of options.compat ?? []) ids.add(endpoint.id);

  // Anything registered in code — an extension's provider, a test's mock — is
  // usable by definition, since nothing about it is waiting on a secret.
  for (const id of options.registered ?? []) {
    if (!NEEDS_KEY.has(id)) ids.add(id);
  }
  return ids;
}
