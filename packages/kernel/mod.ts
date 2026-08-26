/**
 * @module @cobble/kernel
 *
 * A Cordis-style plugin kernel: a context tree, fibers with inertial lifecycles,
 * revertible effects, and inject/provide gating. Everything above this package —
 * the agent loop, the tool registry, the session log, the UI bridge — is a plugin
 * wired through it (PLAN.md §4).
 */

export { Context, createLogger, Kernel, type Logger } from "./src/context.ts";
export { Fiber } from "./src/fiber.ts";
export { Registry } from "./src/registry.ts";
export { Effect, EffectAborted, type EffectHost, runEffect } from "./src/effect.ts";
export { EventBus, type Events, type ListenerOptions, type WaterfallHook } from "./src/events.ts";
export {
  definePlugin,
  type Disposer,
  type EffectResult,
  type EffectSnapshot,
  type FiberSnapshot,
  type FiberState,
  KernelError,
  type Plugin,
  type PluginFn,
  type PluginObject,
  type StandardSchemaResult,
  type StandardSchemaV1,
} from "./src/types.ts";

export const NAME = "@cobble/kernel";
export const VERSION = "0.1.0";
