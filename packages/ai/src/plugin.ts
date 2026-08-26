/**
 * Kernel plugin: provides `ctx.llm` (PLAN.md §5.6).
 *
 * The plugin injects `settings` and `credentials` by *name* — those services are
 * provided by `@cobble/core`, which sits above this package. To keep the import
 * graph acyclic, this file declares only the narrow slice of each service it
 * needs (the "port" interfaces below); core's implementations satisfy them
 * structurally.
 */

import { type Context, definePlugin, type Disposer } from "@cobble/kernel";
import { LlmClient } from "./client.ts";
import { Catalog } from "./catalog.ts";
import { anthropic } from "../providers/anthropic/mod.ts";
import { openai } from "../providers/openai/mod.ts";
import { google } from "../providers/google/mod.ts";
import { type CompatConfig, openaiCompat } from "../providers/openai-compat/mod.ts";
import type { ModelInfo } from "./types.ts";

declare module "@cobble/kernel" {
  interface Context {
    llm: LlmClient;
  }
  interface Events {
    /** A provider registration set changed (key added, endpoint edited). */
    "llm/providers-changed"(providerIds: string[]): void;
  }
}

export interface ProviderSettings {
  anthropic?: { baseUrl?: string };
  openai?: { baseUrl?: string };
  google?: { baseUrl?: string };
  compat?: Array<{ id: string; baseUrl: string; models?: ModelInfo[] }>;
}

/** The slice of `ctx.settings` this plugin reads. */
export interface AiSettingsPort {
  get(): { providers?: ProviderSettings };
}

/** The slice of `ctx.credentials` this plugin reads. */
export interface AiCredentialsPort {
  get(providerId: string): Promise<string | undefined>;
}

/** The slice of `ctx.paths` this plugin reads (optional). */
export interface AiPathsPort {
  home: string;
}

export interface AiPluginConfig {
  /** Extra providers to register (tests inject `MockProvider` here). */
  extraProviders?: Array<
    { provider: Parameters<LlmClient["registerProvider"]>[0]; apiKey?: string }
  >;
  /** Path to a catalog override YAML; defaults to `$COBBLE_HOME/models.yaml`. */
  catalogOverride?: string;
}

function port<T>(ctx: Context, name: string): T | undefined {
  return (ctx as unknown as Record<string, T | undefined>)[name];
}

export const aiPlugin = definePlugin<AiPluginConfig | undefined>({
  name: "ai",
  inject: ["settings", "credentials"],
  provide: ["llm"],
  apply: async (ctx, config) => {
    const settings = port<AiSettingsPort>(ctx, "settings");
    const credentials = port<AiCredentialsPort>(ctx, "credentials");
    const paths = ctx.get("paths" as keyof Context) as AiPathsPort | undefined;

    const overridePath = config?.catalogOverride ??
      (paths ? `${paths.home}/models.yaml` : undefined);
    const catalog = await Catalog.load(overridePath);

    const client = new LlmClient({ catalog });
    ctx.provide("llm", client);

    /** Registration set for the current settings snapshot; replaced on change. */
    let disposers: Disposer[] = [];
    /** Serialises re-registration so two settings changes cannot interleave. */
    let pending: Promise<void> = Promise.resolve();

    const clearRegistrations = () => {
      for (const dispose of disposers.reverse()) dispose();
      disposers = [];
    };

    /**
     * Resolve every provider *first*, then swap the registration set.
     *
     * Reading a key can be slow — the OS keychain is a subprocess — and tearing
     * the old set down before the new one is ready leaves a window in which the
     * client has no providers at all. A turn that starts in that window fails
     * with "no provider registered", which is a lie about the configuration.
     */
    const register = (): Promise<void> => {
      const run = async () => {
        const providers = settings?.get().providers ?? {};
        const next: Array<() => Disposer> = [];
        const registered: string[] = [];

        const first = [
          { provider: anthropic, cfg: providers.anthropic },
          { provider: openai, cfg: providers.openai },
          { provider: google, cfg: providers.google },
        ];
        for (const { provider, cfg } of first) {
          const apiKey = await credentials?.get(provider.id);
          // Register regardless of key presence: a missing key surfaces as an
          // E_AUTH at call time with an actionable message, which is a better
          // failure than "no provider registered".
          const env = {
            apiKey,
            baseUrl: cfg?.baseUrl ?? catalog.providerInfo(provider.id)?.baseUrl,
          };
          next.push(() => client.registerProvider(provider, env));
          registered.push(provider.id);
        }

        for (const endpoint of providers.compat ?? []) {
          const compatConfig: CompatConfig = {
            id: endpoint.id,
            baseUrl: endpoint.baseUrl,
            apiKey: await credentials?.get(endpoint.id),
            models: endpoint.models,
          };
          if (endpoint.models?.length) catalog.upsert(endpoint.models);
          next.push(() =>
            client.registerProvider(openaiCompat(compatConfig), {
              apiKey: compatConfig.apiKey,
              baseUrl: endpoint.baseUrl,
            })
          );
          registered.push(endpoint.id);
        }

        for (const extra of config?.extraProviders ?? []) {
          next.push(() => client.registerProvider(extra.provider, { apiKey: extra.apiKey }));
          registered.push(extra.provider.id);
        }

        // Synchronous from here: no turn can observe a half-registered client.
        clearRegistrations();
        for (const add of next) disposers.push(add());

        ctx.emit("llm/providers-changed", registered);
      };

      pending = pending.then(run, run);
      return pending;
    };

    await register();
    ctx.effect(() => clearRegistrations, "llm providers");

    ctx.on(
      "settings/changed" as never,
      (() => {
        void register().catch((error) =>
          ctx.logger.error("provider re-registration failed", error)
        );
      }) as never,
    );
  },
});
