/**
 * Fibers (PLAN.md §4.4).
 *
 * A fiber is one runtime instantiation of a plugin: its lifecycle state, its
 * committed view of injected services, and its effect tree. Transitions are
 * *inertial* — a reload or unload always runs to completion, then re-checks the
 * target and chains again if it moved while we were busy.
 */

import { Effect, type EffectHost } from "./effect.ts";
import type { Context, Kernel } from "./context.ts";
import {
  type Disposer,
  type EffectSnapshot,
  type FiberSnapshot,
  type FiberState,
  KernelError,
  type Plugin,
  type PluginFn,
  type PluginObject,
  type StandardSchemaV1,
} from "./types.ts";

/** Epoch value meaning "at least one injected service has no active provider". */
const INACTIVE = "INACTIVE";
/** Epoch value for a plugin with no injections. */
const NO_DEPS = "ACTIVE";

function isClass(fn: unknown): boolean {
  return typeof fn === "function" && /^class[\s{]/.test(Function.prototype.toString.call(fn));
}

interface Normalized<C> {
  name: string;
  inject: string[];
  provide: string[];
  Config?: StandardSchemaV1<C, C>;
  apply: PluginFn<C>;
}

function normalize<C>(plugin: Plugin<C>): Normalized<C> {
  if (typeof plugin === "function") {
    if (isClass(plugin)) {
      const Ctor = plugin as unknown as {
        new (ctx: Context, config: C): unknown;
        inject?: string[];
        provide?: string[];
        Config?: StandardSchemaV1<C, C>;
        name: string;
      };
      return {
        name: Ctor.name || "anonymous",
        inject: Ctor.inject ?? [],
        provide: Ctor.provide ?? [],
        Config: Ctor.Config,
        apply: (ctx, config) => {
          new Ctor(ctx, config);
        },
      };
    }
    return { name: plugin.name || "anonymous", inject: [], provide: [], apply: plugin };
  }
  const obj = plugin as PluginObject<C>;
  if (typeof obj?.apply !== "function") {
    throw new KernelError("E_BAD_PLUGIN", "plugin must be a function or have an apply() method");
  }
  return {
    name: obj.name ?? obj.apply.name ?? "anonymous",
    inject: obj.inject ?? [],
    provide: obj.provide ?? [],
    Config: obj.Config,
    apply: obj.apply,
  };
}

// deno-lint-ignore no-explicit-any
export class Fiber<C = any> implements EffectHost {
  readonly uid: number;
  readonly name: string;
  readonly plugin: Plugin<C>;
  readonly parent: Fiber | null;
  /** Context that called `.plugin()`; the fiber's own ctx extends it. */
  readonly sourceCtx: Context | undefined;
  readonly children: Fiber[] = [];
  readonly inject: string[];
  /** Services the plugin declared it provides (documentation + inspector). */
  readonly declaredProvide: string[];
  /** Services this fiber has actually provided, live. */
  readonly providedNames = new Set<string>();

  state: FiberState = "pending";
  error: unknown;
  /** Config after schema validation; the raw value until the first load. */
  config: C;
  /** The context handed to `apply`. */
  ctx!: Context;

  private readonly kernel: Kernel;
  private readonly applyFn: PluginFn<C>;
  private readonly schema?: StandardSchemaV1<C, C>;
  private rawConfig: C;

  /** Committed view of injected services; survives the fiber's own teardown. */
  snapshot = new Map<string, unknown>();

  private rootEffect: Effect = new Effect("fiber", null);
  private scopeStack: Effect[] = [this.rootEffect];
  /** Epoch the fiber is currently settled at; `null` when not loaded. */
  private settledEpoch: string | null = null;
  /** Epoch the in-flight load is targeting (drives {@link aborted}). */
  private loadEpoch: string | null = null;
  private inertia: Promise<void> | null = null;
  private tickSeq = 0;
  private disposeRequested = false;
  private reloadRequested = false;

  constructor(
    kernel: Kernel,
    plugin: Plugin<C>,
    config: C,
    parent: Fiber | null,
    sourceCtx: Context | undefined,
  ) {
    const n = normalize(plugin);
    this.kernel = kernel;
    this.plugin = plugin;
    this.parent = parent;
    this.sourceCtx = sourceCtx;
    this.uid = kernel.nextUid();
    this.name = n.name;
    this.inject = n.inject;
    this.declaredProvide = n.provide;
    this.applyFn = n.apply;
    this.schema = n.Config;
    this.rawConfig = config;
    this.config = config;
    parent?.children.push(this);
  }

  // ── EffectHost ──────────────────────────────────────────────────────────────

  currentScope(): Effect {
    return this.scopeStack[this.scopeStack.length - 1]!;
  }

  pushScope(effect: Effect): void {
    this.scopeStack.push(effect);
  }

  popScope(): void {
    if (this.scopeStack.length > 1) this.scopeStack.pop();
  }

  /** True once the target moved away from the epoch currently being loaded. */
  aborted(): boolean {
    if (this.disposeRequested) return true;
    if (this.loadEpoch === null) return false;
    return this.computeEpoch() !== this.loadEpoch;
  }

  reportError(error: unknown): void {
    this.kernel.reportError(error, this);
  }

  /** Register a tracked effect on this fiber's current scope. */
  addEffect(disposer: Disposer, label: string): Disposer {
    const effect = new Effect(label, this.currentScope());
    effect.push(disposer);
    return () => effect.dispose();
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /**
   * Target epoch: `INACTIVE` when any injected service lacks an active provider,
   * otherwise the joined provider identities (uid, not value — a hot-swap to an
   * identical value still restarts dependents, per §4.2).
   */
  computeEpoch(): string {
    if (this.inject.length === 0) return NO_DEPS;
    const parts: string[] = [];
    for (const name of this.inject) {
      const entry = this.kernel.services.get(name);
      if (!entry || entry.fiber.state !== "active") return INACTIVE;
      parts.push(`${name}#${entry.fiber.uid}`);
    }
    return parts.join("|");
  }

  /** True while a load/unload transition is in flight. */
  get busy(): boolean {
    return this.inertia !== null;
  }

  /** @internal Root fiber only: become active without running the load machinery. */
  markActive(ctx: Context): void {
    this.ctx = ctx;
    this.settledEpoch = NO_DEPS;
    this.state = "active";
  }

  /** Re-evaluate the target and chain a transition if it moved. */
  refresh(): void {
    if (this.state === "disposed") return;
    void this.tick().catch((e) => this.kernel.reportError(e, this));
  }

  /** Resolve once no transition is in flight. */
  async settle(): Promise<void> {
    while (this.inertia) await this.inertia;
  }

  private tick(): Promise<void> {
    if (this.inertia) return this.inertia;
    const seq = ++this.tickSeq;
    const p = (async () => {
      // Defer one microtask so the assignment below lands before `finally`.
      await null;
      try {
        await this.runTransitions();
      } finally {
        // Clear synchronously at the end of the body, so a refresh() arriving
        // in the same microtask starts a fresh transition instead of awaiting
        // this one, which is already past its last epoch check.
        if (this.tickSeq === seq) this.inertia = null;
      }
    })();
    this.inertia = p;
    return p;
  }

  private async runTransitions(): Promise<void> {
    for (;;) {
      if (this.reloadRequested && this.settledEpoch !== null) {
        this.reloadRequested = false;
        await this.doUnload();
        continue;
      }
      this.reloadRequested = false;

      const epoch = this.disposeRequested ? INACTIVE : this.computeEpoch();
      const want = epoch === INACTIVE ? null : epoch;
      if (want === this.settledEpoch) return;

      if (this.settledEpoch !== null) await this.doUnload();
      else await this.doLoad(want!);
    }
  }

  private setState(next: FiberState): void {
    if (this.state === next) return;
    const prev = this.state;
    const wasActive = prev === "active";
    this.state = next;
    this.kernel.events.emit("internal/status", this, prev);
    // Becoming (or ceasing to be) active changes what dependents can see.
    if (wasActive !== (next === "active") && this.providedNames.size > 0) {
      this.kernel.refreshDependents(this.providedNames);
    }
  }

  private async doLoad(epoch: string): Promise<void> {
    this.setState("loading");
    this.loadEpoch = epoch;
    this.rootEffect = new Effect(`fiber:${this.name}`, null);
    this.scopeStack = [this.rootEffect];

    try {
      this.config = await this.validateConfig();

      // Commit the service view this fiber will read for its whole lifetime.
      this.snapshot = new Map();
      for (const name of this.inject) {
        const entry = this.kernel.services.get(name);
        if (entry) this.snapshot.set(name, entry.value);
      }

      this.ctx = this.kernel.createContext(this);
      await this.applyFn(this.ctx, this.config);
      // Async effect bodies registered by apply() must finish before we call the
      // fiber active — dependents rely on its services being in place.
      await this.rootEffect.settle();

      this.error = undefined;
      this.settledEpoch = epoch;
      this.loadEpoch = null;
      this.setState("active");
    } catch (error) {
      this.error = error;
      // Settle at this epoch so we don't spin; a service change will retry.
      this.settledEpoch = epoch;
      this.loadEpoch = null;
      this.kernel.withdrawAll(this);
      await this.rootEffect.rollback();
      this.setState("failed");
      this.kernel.reportError(error, this);
    }
  }

  private async validateConfig(): Promise<C> {
    if (!this.schema) return this.rawConfig;
    const result = await this.schema["~standard"].validate(this.rawConfig);
    if (result.issues) {
      const detail = result.issues.map((i) => i.message).join("; ");
      throw new KernelError(
        "E_CONFIG",
        `plugin "${this.name}" config rejected: ${detail}`,
      );
    }
    return result.value;
  }

  /**
   * Teardown order (§4.4): withdraw services first so dependents start unwinding,
   * await those dependents, only then run our own disposables LIFO.
   */
  private async doUnload(): Promise<void> {
    this.setState("unloading");
    this.kernel.unwinding.add(this);
    try {
      const names = [...this.providedNames];
      this.kernel.withdrawAll(this);

      if (names.length > 0) {
        const dependents = this.kernel
          .dependentsOf(names)
          .filter((f) => f !== this && !this.kernel.unwinding.has(f));
        await Promise.all(dependents.map((f) => f.settle()));
      }

      await this.rootEffect.rollback();
    } finally {
      this.kernel.unwinding.delete(this);
    }
    this.snapshot = new Map();
    this.settledEpoch = null;
    this.error = undefined;
    this.setState("pending");
  }

  /** Re-validate a new config, then unload and re-apply. */
  async update(config: C): Promise<void> {
    if (this.state === "disposed") {
      throw new KernelError("E_DISPOSED", `fiber "${this.name}" is disposed`);
    }
    this.rawConfig = config;
    this.reloadRequested = true;
    await this.tick();
  }

  /** Full teardown; the fiber is removed from the registry and cannot restart. */
  async dispose(): Promise<void> {
    if (this.state === "disposed") return;
    this.disposeRequested = true;
    await this.tick();
    if ((this.state as FiberState) === "disposed") return;
    this.state = "disposed";
    this.kernel.registry.delete(this);
    if (this.parent) {
      const i = this.parent.children.indexOf(this);
      if (i >= 0) this.parent.children.splice(i, 1);
    }
    this.kernel.events.emit("internal/plugin", this);
  }

  // ── Introspection ───────────────────────────────────────────────────────────

  getEffects(): EffectSnapshot[] {
    return this.rootEffect.children.map((c) => c.snapshot());
  }

  toJSON(): FiberSnapshot {
    return {
      uid: this.uid,
      name: this.name,
      state: this.state,
      inject: [...this.inject],
      provide: [...new Set([...this.declaredProvide, ...this.providedNames])],
      error: this.error === undefined ? undefined : String(this.error),
      effects: this.getEffects(),
      children: this.children.map((c) => c.toJSON()),
    };
  }
}
