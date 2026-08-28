/**
 * `ctx.settings` (PLAN.md §7.1).
 *
 * A zod-validated `settings.json` with atomic writes and a live file watcher.
 * Anything that influences a model request must be a record, a setting, a
 * profile field, or a visible plugin (§16) — this is the "setting" half.
 */

import { z } from "zod";
import { dirname, join } from "@std/path";
import { definePlugin } from "@cobble/kernel";
import type { Disposer } from "@cobble/kernel";

export const PermissionRuleSchema = z.object({
  tool: z.string().min(1),
  specifier: z.string().optional(),
  action: z.enum(["allow", "deny", "ask"]),
});

export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

const ModelPricingSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

const ModelInfoSchema = z.object({
  ref: z.object({ provider: z.string(), model: z.string() }),
  displayName: z.string(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  pricing: ModelPricingSchema.optional(),
  supports: z.object({
    tools: z.boolean(),
    images: z.boolean(),
    reasoning: z.boolean(),
    promptCaching: z.boolean(),
  }),
  thinkingStyle: z.enum(["adaptive", "budget", "effort", "none"]).optional(),
});

export const SettingsSchema = z.object({
  version: z.literal(1).default(1),
  theme: z.enum(["system", "light", "dark"]).default("system"),
  defaultProfile: z.string().default("general"),
  providers: z.object({
    anthropic: z.object({ baseUrl: z.string().optional() }).optional(),
    openai: z.object({ baseUrl: z.string().optional() }).optional(),
    google: z.object({ baseUrl: z.string().optional() }).optional(),
    compat: z.array(z.object({
      id: z.string().min(1),
      baseUrl: z.string().min(1),
      models: z.array(ModelInfoSchema).default([]),
    })).default([]),
  }).default({ compat: [] }),
  permissions: z.object({
    mode: z.enum(["ask", "acceptEdits", "readOnly"]).default("ask"),
    rules: z.array(PermissionRuleSchema).default([]),
  }).default({ mode: "ask", rules: [] }),
  compaction: z.object({
    auto: z.boolean().default(true),
    thresholdRatio: z.number().min(0.1).max(0.99).default(0.8),
    keepTailTokens: z.number().int().positive().default(30_000),
  }).default({ auto: true, thresholdRatio: 0.8, keepTailTokens: 30_000 }),
  telemetry: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  ui: z.object({
    fontSize: z.number().int().min(10).max(20).default(13),
    devMode: z.boolean().default(false),
    hideToTray: z.boolean().optional(),
  }).default({ fontSize: 13, devMode: false }),
});

export type Settings = z.infer<typeof SettingsSchema>;

export function defaultSettings(): Settings {
  return SettingsSchema.parse({});
}

export interface SettingsService {
  get(): Settings;
  /** Merge a partial patch, validate, and write atomically. */
  update(patch: DeepPartial<Settings>): Promise<Settings>;
  /** Replace wholesale (settings UI "save"). */
  replace(next: Settings): Promise<Settings>;
  readonly path: string;
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer _U> ? T[K]
    : T[K] extends object ? DeepPartial<T[K]>
    : T[K];
};

declare module "@cobble/kernel" {
  interface Context {
    settings: SettingsService;
  }
  interface Events {
    "settings/changed"(next: Settings, prev: Settings): void;
  }
}

/** Recursive merge; arrays replace wholesale so a rule list can be emptied. */
export function mergeSettings<T>(base: T, patch: DeepPartial<T>): T {
  if (patch === undefined) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) continue;
    const current = out[key];
    if (
      value !== null && typeof value === "object" && !Array.isArray(value) &&
      current !== null && typeof current === "object" && !Array.isArray(current)
    ) {
      out[key] = mergeSettings(current, value as DeepPartial<unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/** Write via temp file + rename so a crash never leaves a half-written config. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await Deno.mkdir(dir, { recursive: true });
  const temp = join(dir, `.${crypto.randomUUID()}.tmp`);
  await Deno.writeTextFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await Deno.rename(temp, path);
}

export async function readSettingsFile(path: string): Promise<Settings> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return defaultSettings();
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = SettingsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;

  // Name the file and the field: this message is what the person has to act on.
  const detail = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  throw new Error(`${path} is invalid — ${detail}`);
}

export const settingsPlugin = definePlugin({
  name: "settings",
  inject: ["paths"],
  provide: ["settings"],
  apply: async (ctx) => {
    const path = ctx.paths.settingsFile;
    let current = await readSettingsFile(path);

    // Materialise defaults on first boot so the file is discoverable/editable.
    try {
      await Deno.stat(path);
    } catch {
      await writeJsonAtomic(path, current);
    }

    const apply = async (next: Settings): Promise<Settings> => {
      const previous = current;
      current = SettingsSchema.parse(next);
      // `current` is updated before the write, so the watcher event this causes
      // re-reads identical content and stops there. That comparison is what
      // makes a self-triggered reload a no-op; a timed "we are writing" flag
      // was only saving the read, and it swallowed any genuine external edit
      // that happened to land inside its window.
      await writeJsonAtomic(path, current);
      ctx.emit("settings/changed", current, previous);
      return current;
    };

    const service: SettingsService = {
      path,
      get: () => current,
      update: (patch) => apply(mergeSettings(current, patch)),
      replace: (next) => apply(next),
    };
    ctx.provide("settings", service);

    ctx.effect(() => {
      const watcher = Deno.watchFs(ctx.paths.home);
      let timer: ReturnType<typeof setTimeout> | undefined;

      (async () => {
        for await (const event of watcher) {
          if (!event.paths.includes(path)) continue;
          if (event.kind !== "modify" && event.kind !== "create") continue;
          // Editors write in bursts; settle before re-reading.
          clearTimeout(timer);
          timer = setTimeout(async () => {
            try {
              const next = await readSettingsFile(path);
              const previous = current;
              if (JSON.stringify(next) === JSON.stringify(previous)) return;
              current = next;
              ctx.emit("settings/changed", next, previous);
            } catch (error) {
              ctx.logger.warn("settings.json is invalid; keeping the loaded values", error);
            }
          }, 80);
        }
      })().catch(() => {/* watcher closed during teardown */});

      return () => {
        clearTimeout(timer);
        watcher.close();
      };
    }, "settings watcher") satisfies Disposer;
  },
});
