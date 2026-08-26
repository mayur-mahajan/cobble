/** Core kernel vocabulary (PLAN.md §4.1). */

import type { Context } from "./context.ts";
import type { Fiber } from "./fiber.ts";

/** Undo function for a tracked side effect. May be async. */
export type Disposer = () => void | Promise<void>;

/**
 * What an effect callback may return. Generators let one effect acquire several
 * resources and roll back partially if a later acquisition throws (§4.3).
 */
export type EffectResult =
  | void
  | Disposer
  | Promise<void | Disposer>
  | Generator<Disposer, void, unknown>
  | AsyncGenerator<Disposer, void, unknown>;

/** Minimal Standard Schema surface the kernel validates plugin config against. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: unknown }> };

export type PluginFn<C> = (ctx: Context, config: C) => void | Promise<void>;

export interface PluginObject<C> {
  name?: string;
  /** Services this plugin requires before its body runs. */
  inject?: string[];
  /** Services this plugin will provide (introspection + docs). */
  provide?: string[];
  /** Standard Schema (zod v4 qualifies) validated at fiber creation. */
  Config?: StandardSchemaV1<C, C>;
  apply: PluginFn<C>;
}

export type Plugin<C = unknown> = PluginFn<C> | PluginObject<C>;

/**
 * Identity helper that gives `apply`'s parameters contextual types. Annotating a
 * plugin as `Plugin<C>` loses inference because it is a union, so every plugin
 * in the workspace is written as `definePlugin({ … })`.
 */
export function definePlugin<C = undefined>(plugin: PluginObject<C>): PluginObject<C> {
  return plugin;
}

export type FiberState =
  | "pending"
  | "loading"
  | "active"
  | "failed"
  | "unloading"
  | "disposed";

/** Errors thrown by the kernel carry a stable machine-readable code. */
export class KernelError extends Error {
  override readonly name = "KernelError";
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** Structural view of a fiber for introspection surfaces (plugin inspector). */
export interface FiberSnapshot {
  uid: number;
  name: string;
  state: FiberState;
  inject: string[];
  provide: string[];
  error?: string;
  effects: EffectSnapshot[];
  children: FiberSnapshot[];
}

export interface EffectSnapshot {
  label: string;
  children: EffectSnapshot[];
}

export type { Context, Fiber };
