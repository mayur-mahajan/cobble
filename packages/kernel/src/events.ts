/**
 * Ephemeral runtime event bus (PLAN.md §4.5).
 *
 * This is the *runtime* plane. The durable plane (session JSONL) lives in
 * `@cobble/core`; the two are never mixed (design principle §1.2.5).
 *
 * Other packages extend the event map by declaration merging:
 * ```ts
 * declare module "@cobble/kernel" {
 *   interface Events { "loop/turn-start"(turnId: string): void }
 * }
 * ```
 */

import type { Disposer, FiberState } from "./types.ts";
import type { Fiber } from "./fiber.ts";

/** Middleware listener shape for `waterfall` dispatch. */
export type WaterfallHook<P> = (
  payload: P,
  next: (payload?: P) => Promise<P>,
) => P | Promise<P> | void | Promise<void>;

// deno-lint-ignore no-explicit-any
type AnyListener = (...args: any[]) => any;

export interface Events {
  /** A fiber was created or removed from the registry. */
  "internal/plugin"(fiber: Fiber): void;
  /** A fiber changed lifecycle state. */
  "internal/status"(fiber: Fiber, prev: FiberState): void;
  /** A service gained (`provider`) or lost (`null`) its provider. */
  "internal/service"(name: string, provider: Fiber | null): void;
  /** Any error the kernel caught on a plugin's behalf. */
  "internal/error"(error: unknown, fiber: Fiber | null): void;
}

interface Registration {
  fn: AnyListener;
  once: boolean;
}

export interface ListenerOptions {
  prepend?: boolean;
}

export class EventBus {
  private readonly listeners = new Map<string, Registration[]>();
  /** Set by the kernel so listener errors surface on `internal/error`. */
  onError: (error: unknown) => void = () => {};

  on(name: string, fn: AnyListener, opts: ListenerOptions = {}): Disposer {
    return this.add(name, { fn, once: false }, opts);
  }

  once(name: string, fn: AnyListener, opts: ListenerOptions = {}): Disposer {
    return this.add(name, { fn, once: true }, opts);
  }

  private add(name: string, reg: Registration, opts: ListenerOptions): Disposer {
    const list = this.listeners.get(name) ?? [];
    if (opts.prepend) list.unshift(reg);
    else list.push(reg);
    this.listeners.set(name, list);
    let armed = true;
    return () => {
      if (!armed) return;
      armed = false;
      const current = this.listeners.get(name);
      if (!current) return;
      const i = current.indexOf(reg);
      if (i >= 0) current.splice(i, 1);
      if (current.length === 0) this.listeners.delete(name);
    };
  }

  /** Snapshot so listeners added or removed during dispatch don't disturb it. */
  private snapshot(name: string): Registration[] {
    const list = this.listeners.get(name);
    return list ? [...list] : [];
  }

  private consume(name: string, reg: Registration): void {
    if (!reg.once) return;
    const current = this.listeners.get(name);
    if (!current) return;
    const i = current.indexOf(reg);
    if (i >= 0) current.splice(i, 1);
  }

  listenerCount(name: string): number {
    return this.listeners.get(name)?.length ?? 0;
  }

  /** Fire-and-forget: every listener runs; individual failures are reported, not thrown. */
  // deno-lint-ignore no-explicit-any
  emit(name: string, ...args: any[]): void {
    for (const reg of this.snapshot(name)) {
      this.consume(name, reg);
      try {
        const out = reg.fn(...args);
        if (out instanceof Promise) out.catch((e) => this.onError(e));
      } catch (e) {
        this.onError(e);
      }
    }
  }

  /** First listener to return something other than `undefined` wins. Synchronous. */
  // deno-lint-ignore no-explicit-any
  bail(name: string, ...args: any[]): unknown {
    for (const reg of this.snapshot(name)) {
      this.consume(name, reg);
      const out = reg.fn(...args);
      if (out !== undefined) return out;
    }
    return undefined;
  }

  /** Awaits listeners in order; first non-`undefined` result wins. */
  // deno-lint-ignore no-explicit-any
  async serial(name: string, ...args: any[]): Promise<unknown> {
    for (const reg of this.snapshot(name)) {
      this.consume(name, reg);
      const out = await reg.fn(...args);
      if (out !== undefined) return out;
    }
    return undefined;
  }

  /** Runs every listener concurrently; rejections are reported, not thrown. */
  // deno-lint-ignore no-explicit-any
  async parallel(name: string, ...args: any[]): Promise<void> {
    const regs = this.snapshot(name);
    for (const reg of regs) this.consume(name, reg);
    const results = await Promise.allSettled(regs.map((r) => r.fn(...args)));
    for (const r of results) if (r.status === "rejected") this.onError(r.reason);
  }

  /**
   * Middleware chain. Each listener gets `(payload, next)`; calling `next(p)` runs
   * the rest of the chain and returns its result. A listener that returns without
   * calling `next` short-circuits the chain with its own value.
   */
  async waterfall<P>(name: string, initial: P): Promise<P> {
    const regs = this.snapshot(name);
    for (const reg of regs) this.consume(name, reg);

    const dispatch = async (index: number, payload: P): Promise<P> => {
      if (index >= regs.length) return payload;
      const reg = regs[index]!;
      let nextCalled = false;
      let nextResult: P = payload;
      const next = async (override?: P): Promise<P> => {
        nextCalled = true;
        nextResult = await dispatch(index + 1, override === undefined ? payload : override);
        return nextResult;
      };
      const out = await reg.fn(payload, next);
      if (out !== undefined) return out as P;
      return nextCalled ? nextResult : payload;
    };

    return await dispatch(0, initial);
  }

  /** Drop every listener (kernel shutdown). */
  clear(): void {
    this.listeners.clear();
  }
}
