/**
 * Context and kernel state (PLAN.md §4.2).
 *
 * `Context` is the single object every plugin receives. It is a Proxy: known
 * members resolve normally, unknown ones resolve as *services* against the
 * fiber's committed snapshot. Reading a service the plugin never declared in
 * `inject` throws — that is what keeps seams honest (§1.2.2).
 */

import { EventBus, type Events, type ListenerOptions } from "./events.ts";
import { Registry } from "./registry.ts";
import { Fiber } from "./fiber.ts";
import { runEffect } from "./effect.ts";
import {
  type Disposer,
  type EffectResult,
  type FiberSnapshot,
  KernelError,
  type Plugin,
} from "./types.ts";

/** Escape hatch used internally to reach a Context proxy's backing object. */
const RAW = Symbol.for("cobble.context.raw");

/** Property names JS runtimes probe for; never treated as services. */
const NON_SERVICE = new Set([
  "then",
  "catch",
  "finally",
  "toJSON",
  "toString",
  "valueOf",
  "constructor",
  "inspect",
  "$$typeof",
  "asymmetricMatch",
  "nodejs.util.inspect.custom",
]);

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(name: string): Logger;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

function envLevel(): number {
  try {
    const raw = Deno.env.get("COBBLE_LOG")?.toLowerCase();
    if (raw && raw in LEVELS) return LEVELS[raw as keyof typeof LEVELS];
  } catch {
    // --allow-env not granted; fall through to the default.
  }
  return LEVELS.info;
}

export function createLogger(scope = "cobble", threshold = envLevel()): Logger {
  const emit = (level: keyof typeof LEVELS, args: unknown[]) => {
    if (LEVELS[level] < threshold) return;
    const line = `${level.padEnd(5)} ${scope}`;
    if (level === "error") console.error(line, ...args);
    else if (level === "warn") console.warn(line, ...args);
    else console.log(line, ...args);
  };
  return {
    debug: (...a) => emit("debug", a),
    info: (...a) => emit("info", a),
    warn: (...a) => emit("warn", a),
    error: (...a) => emit("error", a),
    child: (name) => createLogger(`${scope}:${name}`, threshold),
  };
}

interface ServiceEntry {
  fiber: Fiber;
  value: unknown;
}

interface ContextTarget {
  _kernel: Kernel;
  fiber: Fiber;
}

/** Shared state for one context realm. Not exported as a plugin surface. */
export class Kernel {
  readonly events = new EventBus();
  readonly registry = new Registry();
  readonly services = new Map<string, ServiceEntry>();
  /** Fibers currently tearing down, so cyclic dependents don't deadlock. */
  readonly unwinding = new Set<Fiber>();
  /** Services readable without declaring them in `inject`. */
  readonly builtins = new Set<string>(["registry", "events", "logger"]);

  rootFiber!: Fiber;
  rootContext!: Context;

  private uid = 0;

  nextUid(): number {
    return this.uid++;
  }

  createContext(fiber: Fiber): Context {
    const source = fiber.sourceCtx ?? this.rootContext;
    return source.extend({ fiber });
  }

  setService(name: string, value: unknown, fiber: Fiber): void {
    const previous = this.services.get(name);
    if (previous && previous.fiber !== fiber) {
      previous.fiber.providedNames.delete(name);
    }
    this.services.set(name, { fiber, value });
    fiber.providedNames.add(name);
    this.events.emit("internal/service", name, fiber);
    this.refreshDependents([name]);
  }

  unsetService(name: string, fiber: Fiber): void {
    const current = this.services.get(name);
    if (!current || current.fiber !== fiber) {
      fiber.providedNames.delete(name);
      return;
    }
    this.services.delete(name);
    fiber.providedNames.delete(name);
    this.events.emit("internal/service", name, null);
    this.refreshDependents([name]);
  }

  /** Withdraw every service a fiber provides (first step of its teardown). */
  withdrawAll(fiber: Fiber): void {
    for (const name of [...fiber.providedNames]) this.unsetService(name, fiber);
  }

  dependentsOf(names: readonly string[]): Fiber[] {
    return this.registry.list().filter((f) => f.inject.some((n) => names.includes(n)));
  }

  refreshDependents(names: Iterable<string>): void {
    const list = [...names];
    for (const fiber of this.dependentsOf(list)) fiber.refresh();
  }

  reportError(error: unknown, fiber: Fiber | null): void {
    if (this.events.listenerCount("internal/error") === 0) {
      this.rootContext?.logger?.error(
        `unhandled plugin error${fiber ? ` in "${fiber.name}"` : ""}:`,
        error,
      );
    }
    this.events.emit("internal/error", error, fiber);
  }

  /** Resolve when every fiber has finished transitioning. */
  async settle(): Promise<void> {
    for (let guard = 0; guard < 1000; guard++) {
      const busy = this.registry.list().filter((f) => f.busy);
      if (busy.length === 0) return;
      await Promise.all(busy.map((f) => f.settle()));
    }
    throw new KernelError("E_SETTLE_LOOP", "fibers never settled (transition loop)");
  }
}

function resolveService(target: ContextTarget, name: string, strict: boolean): unknown {
  const kernel = target._kernel;
  const fiber = target.fiber;

  // The root context is the app's own; it reads services directly.
  if (!fiber || fiber === kernel.rootFiber) return kernel.services.get(name)?.value;

  // Committed snapshot: a dependency stays readable during the reader's teardown.
  if (fiber.snapshot.has(name)) return fiber.snapshot.get(name);

  if (
    kernel.builtins.has(name) ||
    fiber.providedNames.has(name) ||
    fiber.declaredProvide.includes(name) ||
    fiber.inject.includes(name)
  ) {
    return kernel.services.get(name)?.value;
  }

  // ctx.get() is the undeclared-safe escape hatch: it reads through without
  // enforcing the inject declaration, and yields undefined when unavailable.
  if (!strict) return kernel.services.get(name)?.value;

  throw new KernelError(
    "E_UNDECLARED_INJECT",
    `plugin "${fiber.name}" (fiber #${fiber.uid}) read service "${name}" without declaring it ` +
      `in inject. Add "${name}" to the plugin's inject list, or use ctx.get("${name}").`,
  );
}

/** Reach a Context proxy's backing object. */
function raw(ctx: Context): ContextTarget {
  return (ctx as unknown as Record<symbol, ContextTarget>)[RAW] as ContextTarget;
}

const handler: ProxyHandler<ContextTarget> = {
  get(target, prop, receiver) {
    if (prop === RAW) return target;
    if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
    if (prop in target) return Reflect.get(target, prop, receiver);
    if (NON_SERVICE.has(prop)) return undefined;
    return resolveService(target, prop, true);
  },
  has(target, prop) {
    if (Reflect.has(target, prop)) return true;
    return typeof prop === "string" && target._kernel.services.has(prop);
  },
  set(target, prop, value, receiver) {
    return Reflect.set(target, prop, value, receiver);
  },
};

export class Context {
  /** The fiber this context belongs to. */
  declare readonly fiber: Fiber;
  declare private _kernel: Kernel;

  /** Create a fresh root context with the kernel built-ins wired as services. */
  static create(): Context {
    const kernel = new Kernel();
    const rootPlugin = function root() {};
    const target = Object.create(Context.prototype) as ContextTarget;
    target._kernel = kernel;

    const fiber = new Fiber<undefined>(
      kernel,
      rootPlugin as Plugin<undefined>,
      undefined,
      null,
      undefined,
    );
    target.fiber = fiber;

    const ctx = new Proxy(target, handler) as unknown as Context;
    kernel.rootFiber = fiber;
    kernel.rootContext = ctx;
    fiber.markActive(ctx);
    kernel.registry.add(fiber);

    kernel.events.onError = (error) => kernel.reportError(error, null);

    // Built-ins are ordinary services provided by the root fiber (§4.2).
    kernel.setService("registry", kernel.registry, fiber);
    kernel.setService("events", kernel.events, fiber);
    kernel.setService("logger", createLogger(), fiber);

    return ctx;
  }

  /** Prototype-chained child context; overrides shadow for this branch only. */
  extend(overrides?: object): Context {
    const target = Object.create(raw(this)) as ContextTarget;
    if (overrides) Object.assign(target, overrides);
    return new Proxy(target, handler) as unknown as Context;
  }

  /** Register a revertible side effect on the current fiber (§4.3). */
  effect(cb: () => EffectResult, label = "effect"): Disposer {
    return runEffect(raw(this).fiber, cb, label);
  }

  /** Publish a service. Unwinds automatically when the providing fiber unloads. */
  provide(name: string, value: unknown): Disposer {
    const { _kernel: kernel, fiber } = raw(this);
    return this.effect(() => {
      kernel.setService(name, value, fiber);
      return () => kernel.unsetService(name, fiber);
    }, `provide ${name}`);
  }

  /** Undeclared-safe service read: returns `undefined` instead of throwing. */
  get<K extends keyof Context>(name: K): Context[K] | undefined {
    if (typeof name !== "string") return undefined;
    return resolveService(raw(this), name, false) as Context[K] | undefined;
  }

  /** Instantiate a plugin as a tracked effect of this fiber. */
  plugin<C = undefined>(plugin: Plugin<C>, config?: C): Fiber<C> {
    const target = raw(this);
    const kernel = target._kernel;
    const fiber = new Fiber<C>(kernel, plugin, config as C, target.fiber, this);
    kernel.registry.add(fiber);
    kernel.events.emit("internal/plugin", fiber);
    this.effect(() => {
      fiber.refresh();
      return () => fiber.dispose();
    }, `plugin ${fiber.name}`);
    return fiber;
  }

  /** Scoped mini-plugin: run `cb` once `deps` are available, unwind when they go. */
  inject(deps: string[], cb: (ctx: Context) => void | Disposer): Disposer {
    const fiber = this.plugin({
      name: `inject(${deps.join(",")})`,
      inject: deps,
      apply: (ctx) => {
        const disposer = cb(ctx);
        if (typeof disposer === "function") ctx.effect(() => disposer, "inject-cleanup");
      },
    });
    return () => fiber.dispose();
  }

  // ── Events (registration is a tracked effect) ───────────────────────────────

  on<K extends keyof Events>(
    name: K,
    listener: Events[K],
    opts?: ListenerOptions,
  ): Disposer {
    return this.effect(
      () => raw(this)._kernel.events.on(name as string, listener as never, opts),
      `on ${String(name)}`,
    );
  }

  once<K extends keyof Events>(name: K, listener: Events[K]): Disposer {
    return this.effect(
      () => raw(this)._kernel.events.once(name as string, listener as never),
      `once ${String(name)}`,
    );
  }

  emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void {
    raw(this)._kernel.events.emit(name as string, ...args);
  }

  bail<K extends keyof Events>(
    name: K,
    ...args: Parameters<Events[K]>
  ): ReturnType<Events[K]> | undefined {
    return raw(this)._kernel.events.bail(name as string, ...args) as
      | ReturnType<Events[K]>
      | undefined;
  }

  async serial<K extends keyof Events>(
    name: K,
    ...args: Parameters<Events[K]>
  ): Promise<ReturnType<Events[K]> | undefined> {
    return await raw(this)._kernel.events.serial(name as string, ...args) as
      | ReturnType<Events[K]>
      | undefined;
  }

  async parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void> {
    await raw(this)._kernel.events.parallel(name as string, ...args);
  }

  /** Middleware chain over a mutable payload (`loop/pre-step`, `tool/before`, …). */
  waterfall<P>(name: string, initial: P): Promise<P> {
    return raw(this)._kernel.events.waterfall<P>(name, initial);
  }

  // ── Lifecycle helpers ───────────────────────────────────────────────────────

  /** Resolve once every fiber in the realm has finished transitioning. */
  settle(): Promise<void> {
    return raw(this)._kernel.settle();
  }

  /** Fiber tree for the plugin inspector (§13.3). */
  inspect(): FiberSnapshot {
    return raw(this)._kernel.rootFiber.toJSON();
  }

  /** Tear down the whole realm (app shutdown). */
  async stop(): Promise<void> {
    const kernel = raw(this)._kernel;
    for (const fiber of kernel.rootFiber.children.slice().reverse()) {
      await fiber.dispose();
    }
    await kernel.settle();
    kernel.events.clear();
  }
}

/** Built-in services, merged so `ctx.registry` etc. are typed. */
export interface Context {
  registry: Registry;
  events: EventBus;
  logger: Logger;
}

export { RAW };
