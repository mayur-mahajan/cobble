/** Kernel behaviour suite (PLAN.md §4.6). */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { z } from "zod";
import { Context, type Disposer, type Fiber, KernelError } from "../mod.ts";

declare module "../mod.ts" {
  interface Context {
    alpha: { tag: string };
    beta: { tag: string };
  }
}

function root(): Context {
  return Context.create();
}

// ── 1. provide → inject gating ────────────────────────────────────────────────

Deno.test("dependent waits for its provider, then loads", async () => {
  const ctx = root();
  const order: string[] = [];

  const dependent = ctx.plugin({
    name: "dependent",
    inject: ["alpha"],
    apply: (c) => {
      order.push(`dependent:${c.alpha.tag}`);
    },
  });

  await ctx.settle();
  assertEquals(order, []);
  assertEquals(dependent.state, "pending");

  ctx.plugin({
    name: "provider",
    provide: ["alpha"],
    apply: (c) => {
      order.push("provider");
      c.provide("alpha", { tag: "one" });
    },
  });

  await ctx.settle();
  assertEquals(order, ["provider", "dependent:one"]);
  assertEquals(dependent.state, "active");
});

// ── 2. teardown ordering + readable-during-own-teardown ───────────────────────

Deno.test("provider unload tears dependents down first; service stays readable", async () => {
  const ctx = root();
  const order: string[] = [];
  let seenDuringTeardown: string | undefined;

  const provider = ctx.plugin({
    name: "provider",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "one" });
      c.effect(() => () => {
        order.push("provider-disposed");
      }, "provider-resource");
    },
  });

  ctx.plugin({
    name: "dependent",
    inject: ["alpha"],
    apply: (c) => {
      c.effect(() => () => {
        // Reads resolve against the committed snapshot, so this still works.
        seenDuringTeardown = c.alpha.tag;
        order.push("dependent-disposed");
      }, "dependent-resource");
    },
  });

  await ctx.settle();
  await provider.dispose();
  await ctx.settle();

  assertEquals(order, ["dependent-disposed", "provider-disposed"]);
  assertEquals(seenDuringTeardown, "one");
});

// ── 3. provider hot-swap ──────────────────────────────────────────────────────

Deno.test("hot-swapping a provider restarts dependents against the new one", async () => {
  const ctx = root();
  const seen: string[] = [];

  const first = ctx.plugin({
    name: "first",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "first" });
    },
  });

  ctx.plugin({
    name: "dependent",
    inject: ["alpha"],
    apply: (c) => {
      seen.push(c.alpha.tag);
    },
  });

  await ctx.settle();
  assertEquals(seen, ["first"]);

  ctx.plugin({
    name: "second",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "second" });
    },
  });

  await ctx.settle();
  assertEquals(seen, ["first", "second"]);

  // Identity is the provider fiber, not the value: the first provider going away
  // must not resurrect anything, because it no longer owns the name.
  await first.dispose();
  await ctx.settle();
  assertEquals(seen, ["first", "second"]);
});

// ── 4. effects ────────────────────────────────────────────────────────────────

Deno.test("effects unwind LIFO", async () => {
  const ctx = root();
  const order: string[] = [];

  const fiber = ctx.plugin({
    name: "effects",
    apply: (c) => {
      c.effect(() => () => {
        order.push("a");
      }, "a");
      c.effect(() => () => {
        order.push("b");
      }, "b");
      c.effect(() => () => {
        order.push("c");
      }, "c");
    },
  });

  await ctx.settle();
  await fiber.dispose();
  assertEquals(order, ["c", "b", "a"]);
});

Deno.test("generator effect rolls back partial acquisition on failure", async () => {
  const ctx = root();
  const order: string[] = [];
  let caught: unknown;

  ctx.plugin({
    name: "partial",
    apply: (c) => {
      try {
        c.effect(function* () {
          yield () => {
            order.push("undo-1");
          };
          yield () => {
            order.push("undo-2");
          };
          throw new Error("third resource unavailable");
        }, "multi");
      } catch (e) {
        caught = e;
      }
    },
  });

  await ctx.settle();
  assertEquals(order, ["undo-2", "undo-1"]);
  assertEquals((caught as Error).message, "third resource unavailable");
});

Deno.test("async generator effect rolls back partial acquisition", async () => {
  const ctx = root();
  const order: string[] = [];
  const errors: unknown[] = [];
  ctx.on("internal/error", (e) => errors.push(e));

  ctx.plugin({
    name: "partial-async",
    apply: (c) => {
      c.effect(async function* () {
        await Promise.resolve();
        yield () => {
          order.push("undo-1");
        };
        yield () => {
          order.push("undo-2");
        };
        throw new Error("late failure");
      }, "multi-async");
    },
  });

  await ctx.settle();
  assertEquals(order, ["undo-2", "undo-1"]);
  assertEquals((errors[0] as Error).message, "late failure");
});

Deno.test("disposers are idempotent and unregister themselves", async () => {
  const ctx = root();
  let count = 0;

  const fiber = ctx.plugin({
    name: "idempotent",
    apply: (c) => {
      const off = c.effect(() => () => {
        count++;
      }, "once");
      // Manual disposal, then two redundant calls.
      void off();
      void off();
    },
  });

  await ctx.settle();
  await fiber.dispose();
  assertEquals(count, 1);
});

// ── 5. cascade dispose ────────────────────────────────────────────────────────

Deno.test("disposing a parent fiber kills its subtree", async () => {
  const ctx = root();
  const order: string[] = [];

  const parent = ctx.plugin({
    name: "parent",
    apply: (c) => {
      c.effect(() => () => {
        order.push("parent");
      }, "parent-resource");
      c.plugin({
        name: "child",
        apply: (cc) => {
          cc.effect(() => () => {
            order.push("child");
          }, "child-resource");
          cc.plugin({
            name: "grandchild",
            apply: (ccc) => {
              ccc.effect(() => () => {
                order.push("grandchild");
              }, "grandchild-resource");
            },
          });
        },
      });
    },
  });

  await ctx.settle();
  await parent.dispose();
  await ctx.settle();

  assertEquals(order, ["grandchild", "child", "parent"]);
});

// ── 6. inject discipline ──────────────────────────────────────────────────────

Deno.test("undeclared service access throws; ctx.get does not", async () => {
  const ctx = root();
  let thrown: unknown;
  let viaGet: unknown = "unset";

  ctx.plugin({
    name: "provider",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "one" });
    },
  });

  ctx.plugin({
    name: "sneaky",
    apply: (c) => {
      try {
        void c.alpha;
      } catch (e) {
        thrown = e;
      }
      viaGet = c.get("alpha");
    },
  });

  await ctx.settle();
  assert(thrown instanceof KernelError);
  assertEquals((thrown as KernelError).code, "E_UNDECLARED_INJECT");
  assertEquals(viaGet, { tag: "one" });
});

Deno.test("kernel built-ins are readable without declaring them", async () => {
  const ctx = root();
  let ok = false;
  ctx.plugin({
    name: "builtins",
    apply: (c) => {
      ok = typeof c.logger.info === "function" && typeof c.registry.list === "function";
    },
  });
  await ctx.settle();
  assert(ok);
});

// ── 7. config validation ──────────────────────────────────────────────────────

Deno.test("failed config validation fails only its own fiber", async () => {
  const ctx = root();
  const errors: unknown[] = [];
  ctx.on("internal/error", (e) => errors.push(e));
  let siblingRan = false;

  const Config = z.object({ port: z.number().int() });

  const bad = ctx.plugin({
    name: "bad-config",
    Config,
    apply: () => {
      throw new Error("must not run");
    },
  }, { port: "nope" } as unknown as z.infer<typeof Config>);

  ctx.plugin({
    name: "sibling",
    apply: () => {
      siblingRan = true;
    },
  });

  await ctx.settle();
  assertEquals(bad.state, "failed");
  assert(siblingRan);
  assert(errors.some((e) => e instanceof KernelError && e.code === "E_CONFIG"));
});

Deno.test("a throwing apply fails inert and unwinds what it registered", async () => {
  const ctx = root();
  const order: string[] = [];
  ctx.on("internal/error", () => {});

  const fiber = ctx.plugin({
    name: "thrower",
    apply: (c) => {
      c.effect(() => () => {
        order.push("undone");
      }, "resource");
      throw new Error("boom");
    },
  });

  await ctx.settle();
  assertEquals(fiber.state, "failed");
  assertEquals(order, ["undone"]);
  assertEquals((fiber.error as Error).message, "boom");
});

Deno.test("fiber.update re-validates and re-applies", async () => {
  const ctx = root();
  const seen: number[] = [];
  const Config = z.object({ port: z.number() });

  const fiber = ctx.plugin<z.infer<typeof Config>>({
    name: "configured",
    Config,
    apply: (_c: Context, config: z.infer<typeof Config>) => {
      seen.push(config.port);
    },
  }, { port: 1 });

  await ctx.settle();
  assertEquals(seen, [1]);

  await fiber.update({ port: 2 });
  await ctx.settle();
  assertEquals(seen, [1, 2]);
  assertEquals(fiber.state, "active");
});

// ── 8. waterfall ──────────────────────────────────────────────────────────────

interface Payload {
  value: string;
  denied?: boolean;
}

Deno.test("waterfall runs middleware in order and can short-circuit", async () => {
  const ctx = root();
  const trace: string[] = [];

  ctx.on(
    "test/chain" as never,
    (async (p: Payload, next: (p?: Payload) => Promise<Payload>) => {
      trace.push("one:before");
      const out = await next({ ...p, value: p.value + "|one" });
      trace.push("one:after");
      return out;
    }) as never,
  );

  ctx.on(
    "test/chain" as never,
    (async (p: Payload, next: (p?: Payload) => Promise<Payload>) => {
      trace.push("two");
      return await next({ ...p, value: p.value + "|two" });
    }) as never,
  );

  const result = await ctx.waterfall<Payload>("test/chain", { value: "seed" });
  assertEquals(result.value, "seed|one|two");
  assertEquals(trace, ["one:before", "two", "one:after"]);

  // A listener that never calls next() stops the chain; prepended, it runs first
  // and the two above never see the payload.
  const stop = ctx.on(
    "test/chain" as never,
    ((p: Payload) => ({ ...p, denied: true })) as never,
    { prepend: true },
  );
  const denied = await ctx.waterfall<Payload>("test/chain", { value: "seed" });
  assertEquals(denied.denied, true);
  assertEquals(denied.value, "seed");
  void stop();
});

Deno.test("event listeners unregister when their fiber unloads", async () => {
  const ctx = root();
  let hits = 0;

  const fiber = ctx.plugin({
    name: "listener",
    apply: (c) => {
      c.on(
        "internal/error" as never,
        (() => {
          hits++;
        }) as never,
      );
    },
  });

  await ctx.settle();
  ctx.emit("internal/error", new Error("x"), null);
  assertEquals(hits, 1);

  await fiber.dispose();
  ctx.emit("internal/error", new Error("x"), null);
  assertEquals(hits, 1);
});

// ── extras: inject() scoping + introspection ──────────────────────────────────

Deno.test("ctx.inject runs a scoped block when deps arrive and unwinds when they go", async () => {
  const ctx = root();
  const order: string[] = [];
  let stop: Disposer | undefined;

  ctx.plugin({
    name: "host",
    apply: (c) => {
      stop = c.inject(["alpha"], (scoped) => {
        order.push(`in:${scoped.alpha.tag}`);
        return () => {
          order.push("out");
        };
      });
    },
  });

  await ctx.settle();
  assertEquals(order, []);

  const provider = ctx.plugin({
    name: "provider",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "one" });
    },
  });
  await ctx.settle();
  assertEquals(order, ["in:one"]);

  await provider.dispose();
  await ctx.settle();
  assertEquals(order, ["in:one", "out"]);
  await stop?.();
});

Deno.test("inspect() reports the fiber tree with effect labels", async () => {
  const ctx = root();
  ctx.plugin({
    name: "inspected",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "one" });
      c.effect(() => () => {}, "socket");
    },
  });
  await ctx.settle();

  const tree = ctx.inspect();
  const node = tree.children.find((c) => c.name === "inspected");
  assert(node, "expected the plugin in the fiber tree");
  assertEquals(node.state, "active");
  assertEquals(node.provide, ["alpha"]);
  assertEquals(node.effects.map((e) => e.label), ["provide alpha", "socket"]);
});

Deno.test("plugin registry enumerates fibers per plugin", async () => {
  const ctx = root();
  const plugin = { name: "twice", apply: () => {} };
  ctx.plugin(plugin);
  ctx.plugin(plugin);
  await ctx.settle();
  assertEquals(ctx.registry.get(plugin).length, 2);
});

Deno.test("a malformed plugin is rejected outright", () => {
  const ctx = root();
  assertThrows(
    () => ctx.plugin({} as never),
    KernelError,
    "plugin must be a function",
  );
});

Deno.test("update() on a disposed fiber rejects", async () => {
  const ctx = root();
  const fiber = ctx.plugin({ name: "gone", apply: () => {} });
  await ctx.settle();
  await fiber.dispose();
  await assertRejects(() => fiber.update(undefined), KernelError, "disposed");
});

Deno.test("class plugins are supported", async () => {
  const ctx = root();
  let built = "";

  class Widget {
    static inject = ["alpha"];
    constructor(c: Context) {
      built = c.alpha.tag;
    }
  }

  ctx.plugin({
    name: "p",
    provide: ["alpha"],
    apply: (c) => {
      c.provide("alpha", { tag: "w" });
    },
  });
  ctx.plugin(Widget as never);
  await ctx.settle();
  assertEquals(built, "w");
});

Deno.test("ctx.stop tears the whole realm down", async () => {
  const ctx = root();
  const order: string[] = [];
  ctx.plugin({
    name: "one",
    apply: (c) => {
      c.effect(() => () => {
        order.push("one");
      }, "r");
    },
  });
  ctx.plugin({
    name: "two",
    apply: (c) => {
      c.effect(() => () => {
        order.push("two");
      }, "r");
    },
  });
  await ctx.settle();
  await ctx.stop();
  assertEquals(order, ["two", "one"]);
});

Deno.test("fibers reload when a dependency reappears", async () => {
  const ctx = root();
  let loads = 0;

  ctx.plugin({
    name: "dependent",
    inject: ["alpha"],
    apply: () => {
      loads++;
    },
  });

  const makeProvider = (): Fiber =>
    ctx.plugin({
      name: "provider",
      provide: ["alpha"],
      apply: (c) => {
        c.provide("alpha", { tag: "x" });
      },
    });

  const p1 = makeProvider();
  await ctx.settle();
  assertEquals(loads, 1);

  await p1.dispose();
  await ctx.settle();
  assertEquals(loads, 1);

  makeProvider();
  await ctx.settle();
  assertEquals(loads, 2);
});
