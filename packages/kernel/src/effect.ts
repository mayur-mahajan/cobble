/**
 * Revertible effects (PLAN.md §4.3).
 *
 * Every tracked side effect — a service provision, an event listener, a spawned
 * child plugin, an open socket — is wrapped in an {@link Effect}. Effects form a
 * tree per fiber and unwind LIFO, which is what makes runtime self-extension
 * (loading and unloading agent-authored plugins) safe.
 */

import type { Disposer, EffectResult, EffectSnapshot } from "./types.ts";
import { KernelError } from "./types.ts";

/** Signals that setup must stop and roll back (fiber epoch moved mid-load). */
export class EffectAborted extends Error {
  override readonly name = "EffectAborted";
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return typeof v === "object" && v !== null &&
    typeof (v as PromiseLike<unknown>).then === "function";
}

function isAsyncGenerator(v: unknown): v is AsyncGenerator<Disposer, void, unknown> {
  return typeof v === "object" && v !== null &&
    typeof (v as AsyncGenerator<Disposer>)[Symbol.asyncIterator] === "function";
}

function isGenerator(v: unknown): v is Generator<Disposer, void, unknown> {
  return typeof v === "object" && v !== null &&
    typeof (v as Generator<Disposer>)[Symbol.iterator] === "function" &&
    typeof (v as Generator<Disposer>).next === "function";
}

export class Effect {
  readonly label: string;
  readonly children: Effect[] = [];
  parent: Effect | null;
  /** Resolves once setup finished. Never rejects — failures are reported to the host. */
  ready: Promise<void> = Promise.resolve();

  private disposers: Disposer[] = [];
  /** Idempotence guard: disposal work runs exactly once. */
  private armed = true;

  constructor(label: string, parent: Effect | null) {
    this.label = label;
    this.parent = parent;
    parent?.children.push(this);
  }

  get disposed(): boolean {
    return !this.armed;
  }

  /** Collect a disposer produced by the effect body. */
  push(disposer: Disposer): void {
    if (!this.armed) {
      // Setup completed after the effect was disposed — undo immediately.
      void disposer();
      return;
    }
    this.disposers.push(disposer);
  }

  /** Detach from the parent tree without running disposers. */
  unlink(): void {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
    this.parent = null;
  }

  /** Roll back everything collected so far; the effect stays attached and usable. */
  async rollback(): Promise<void> {
    for (const child of [...this.children].reverse()) await child.dispose();
    this.children.length = 0;
    const disposers = this.disposers;
    this.disposers = [];
    for (let i = disposers.length - 1; i >= 0; i--) await disposers[i]!();
  }

  /** LIFO teardown: children newest-first, then own disposers newest-first. Idempotent. */
  async dispose(): Promise<void> {
    if (!this.armed) return;
    this.armed = false;
    await this.ready;
    await this.rollback();
    this.unlink();
  }

  /**
   * Resolve once this effect and everything it spawned has finished setting up.
   * Child effects registered by an async body are picked up on later rounds.
   */
  async settle(): Promise<void> {
    await this.ready;
    const seen = new Set<Effect>();
    for (;;) {
      const pending = this.children.filter((c) => !seen.has(c));
      if (pending.length === 0) return;
      for (const c of pending) seen.add(c);
      await Promise.all(pending.map((c) => c.settle()));
    }
  }

  snapshot(): EffectSnapshot {
    return { label: this.label, children: this.children.map((c) => c.snapshot()) };
  }
}

/** What {@link runEffect} needs from the owning fiber. */
export interface EffectHost {
  /** Effect the new effect attaches to (top of the fiber's scope stack). */
  currentScope(): Effect;
  pushScope(effect: Effect): void;
  popScope(): void;
  /** True when the fiber moved on and setup should abort + roll back. */
  aborted(): boolean;
  /** Report a setup failure nothing else awaits. */
  reportError(error: unknown): void;
}

/**
 * Run `cb` as a tracked effect of `host`'s current scope and return an idempotent
 * disposer. The disposer is returned synchronously even when setup is async;
 * disposing before setup completes still unwinds correctly.
 */
export function runEffect(host: EffectHost, cb: () => EffectResult, label = "effect"): Disposer {
  const effect = new Effect(label, host.currentScope());

  /** Consume one effect-body outcome; returns a promise only for async setup. */
  const consume = (result: unknown): void | Promise<void> => {
    if (result == null) return;
    if (typeof result === "function") {
      effect.push(result as Disposer);
      return;
    }
    if (isAsyncGenerator(result)) return drainAsync(effect, host, result);
    if (isGenerator(result)) return drainSync(effect, host, result);
    if (isThenable(result)) return Promise.resolve(result).then((v) => consume(v));
    throw new KernelError(
      "E_BAD_EFFECT",
      `effect "${label}" returned ${typeof result}; expected a disposer, generator, or void`,
    );
  };

  host.pushScope(effect);
  try {
    const outcome = consume(cb());
    if (isThenable(outcome)) {
      effect.ready = Promise.resolve(outcome).catch(async (error) => {
        await effect.rollback();
        if (!(error instanceof EffectAborted)) host.reportError(error);
      });
    }
  } catch (error) {
    // Synchronous failure: unwind what was collected, then surface to the caller.
    void effect.dispose();
    throw error;
  } finally {
    host.popScope();
  }

  return () => effect.dispose();
}

function drainSync(
  effect: Effect,
  host: EffectHost,
  gen: Generator<Disposer, void, unknown>,
): void {
  for (const disposer of gen) {
    if (host.aborted()) {
      gen.return?.(undefined as never);
      throw new EffectAborted("fiber epoch changed during effect setup");
    }
    effect.push(disposer);
  }
}

async function drainAsync(
  effect: Effect,
  host: EffectHost,
  gen: AsyncGenerator<Disposer, void, unknown>,
): Promise<void> {
  for await (const disposer of gen) {
    if (host.aborted()) {
      await gen.return?.(undefined as never);
      throw new EffectAborted("fiber epoch changed during effect setup");
    }
    effect.push(disposer);
  }
}
