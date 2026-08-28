# Writing an extension

An extension is a directory in `~/.cobble/extensions/` containing a manifest and
a TypeScript file whose default export is a kernel plugin. It can register
tools, slash commands, and hooks — the same seams the built-in features use.
There is no separate extension API: an extension _is_ a plugin.

```
~/.cobble/extensions/word-count/
  extension.json
  main.ts
```

## The manifest

```json
{
  "name": "word-count",
  "version": "0.1.0",
  "description": "Counts words in a file",
  "entry": "main.ts",
  "enabled": true
}
```

`name` must match `^[a-z0-9][a-z0-9-]*$`. Everything but `name` has a default,
so `{"name": "word-count"}` is a complete manifest.

## Tutorial: the fixture extension

This is the extension the test suite loads (`packages/core/test/extensions.test.ts`).
It is the smallest complete example — a manifest, a plugin, one tool.

```ts
// main.ts
import { z } from "zod";

export default {
  name: "fixture",
  inject: ["tools"],
  apply: (ctx) => {
    ctx.effect(() =>
      ctx.tools.register({
        name: "fixture_tool",
        description: "A fixture tool",
        parameters: z.object({}),
        readOnly: true,
        execute: () =>
          Promise.resolve({ content: [{ type: "text", text: "hello from the extension" }] }),
      }), "tool fixture_tool");
  },
};
```

Three things are doing real work here:

**`inject: ["tools"]`** — the plugin does not load until `ctx.tools` exists. If
the tool registry ever withdrew, this extension would unload and reload with it.
Declare everything you touch; reaching for an undeclared service throws
`E_UNDECLARED_INJECT`.

**`ctx.effect(...)`** — registration is a _revertible effect_ owned by this
extension's fiber. Disabling the extension, reloading it, or shutting the app
down runs the disposer; the tool disappears with no cleanup code of your own.
The second argument is a label, and it is what the plugin inspector shows.

**`readOnly: true`** — read-only tools are auto-allowed in every permission
mode. A tool that writes, runs commands, or reaches the network must leave this
off so the permission gate sees it.

Drop that in `~/.cobble/extensions/fixture/main.ts` with a manifest and run
`/extension reload fixture`. `/help` will list nothing new (it registered no
command), but the model can now call `fixture_tool`.

`/extension new <name>` scaffolds this shape for you.

## What you can import

A release of Cobble is a single compiled binary. `deno compile` welds the module
graph in at build time, and the binary neither installs packages nor fetches
remote modules — so **an extension can only import what the app already
imports.**

| Available                                                                                                                                        | For                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| `zod`                                                                                                                                            | schemas and tool parameters |
| `@cobble/kernel` `@cobble/loop` `@cobble/core` `@cobble/skills` `@cobble/agent` `@cobble/ai`                                                     | the app's own packages      |
| `@std/path` `@std/ulid` `@std/yaml` `@std/media-types` `@std/encoding/hex` `@std/encoding/base64` `@std/fs/expand-glob` `@std/front-matter/yaml` | the standard library        |
| `croner` `@opentelemetry/api`                                                                                                                    | schedules, tracing          |
| any `node:` builtin                                                                                                                              | `node:crypto`, `node:zlib`  |
| relative paths inside the extension                                                                                                              | `./helper.ts`               |

The `Deno.*` globals — `Deno.readTextFile`, `Deno.Command`, `Deno.watchFs` —
need no import and are always available.

Anything else fails at import with `Module not found` (or `Could not find
constraint` for an npm specifier) and the extension loads as `failed`.
`extension_create` rejects an unbundled import before it writes the file; a
hand-written extension finds out at load.

**The list is module-granular, not package-granular.** `@std/path` resolves and
`@std/path/join` does not, though they are the same package — only the exact
specifiers the app itself imports end up in the graph. For the same reason
`@std/assert`, `@std/async`, `@std/jsonc`, `@std/streams`, and `@std/fs` are
_not_ importable despite appearing in the repo's root `deno.json`: they are used
only by tests and scripts, which are not in the binary.

> **Running from source hides this.** `deno task dev` resolves against the root
> import map with the network available, so an extension importing `@std/async`
> works on your machine and is broken for everyone on a release. `deno task
> smoke` loads an extension importing every specifier above against the built
> binary, which is what keeps this table honest.

To make something new importable it is not enough to add it here: a module the
app links must import it too. The list lives in
`packages/core/src/extensions/imports.ts`.

## Registering a tool properly

The fixture calls `ctx.tools.register` inside `ctx.effect` by hand to show what
is happening. In real code use the helper, which does the same thing and infers
the parameter type:

```ts
import { z } from "zod";
import { defineTool, registerTool } from "@cobble/loop";

export default {
  name: "word-count",
  inject: ["tools"],
  apply: (ctx) => {
    registerTool(
      ctx,
      defineTool({
        name: "word_count",
        label: "Count words",
        description: "Count the words in a UTF-8 text file. Returns the count as a number.",
        parameters: z.object({
          path: z.string().describe("Absolute path to the file"),
        }),
        readOnly: true,
        summarize: (args) => args.path,
        specifier: (args, cwd) => new URL(args.path, `file://${cwd}/`).pathname,
        execute: async ({ path }) => {
          const text = await Deno.readTextFile(path);
          const count = text.split(/\s+/).filter(Boolean).length;
          return { content: [{ type: "text", text: String(count) }] };
        },
      }),
    );
  },
};
```

`description` is the only documentation the model gets — write it for the
model, not for a human reading your source. `label` is what people see.

**`specifier` is the permission subject.** It must be canonical and absolute:
a rule written for `/home/me/notes/**` cannot match if your tool reports
`notes/today.md`. Resolve against the `cwd` argument, which is the session's
working directory. A tool with no `specifier` is gated by name alone.

Full `ToolDef` and `ToolContext` signatures are in
[architecture.md](architecture.md#ctxtools--cobbleloop).

## Registering a command

```ts
import { registerCommand } from "@cobble/core";

registerCommand(ctx, {
  name: "wc",
  description: "Count words in a file",
  argumentHint: "<path>",
  args: [{
    name: "path",
    description: "File to count",
    required: true,
    complete: async (prefix, ctx) => (await listFiles(ctx)).filter((f) => f.startsWith(prefix)),
  }],
  run: async ({ args, flags, sessionId, ctx }) => {
    const text = await Deno.readTextFile(args[0]!);
    return { kind: "message", text: `${text.split(/\s+/).length} words` };
  },
});
```

Use `registerCommand` rather than `ctx.commands.register` directly: it stamps
`ownerCtx` on the spec so `run` can reach the services _your_ plugin injected.
Registering directly gives you the registry's context, which cannot see them.

`run` returns one of three outcomes: `{kind: "message", text}` (a dim system
note in the thread), `{kind: "prompt", parts}` (becomes a user turn — this is
how skills are invoked), or `{kind: "ui", view, props}` (opens a UI surface).

Commands may have `subcommands`, and the slash popup drills into them.

## Hooking the loop

The three waterfall hooks are the middleware plane. Return the payload
(modified or not), or return nothing to leave it alone.

```ts
export default {
  name: "no-secrets",
  inject: ["tools"],
  apply: (ctx) => {
    // Refuse any tool call whose arguments mention a private key path.
    ctx.on("tool/before", (payload) => {
      const args = JSON.stringify(payload.call.args);
      if (args.includes("id_rsa")) {
        payload.deny = "Private key paths are off limits in this workspace.";
      }
      return payload;
    });

    // Trim enormous results before the model pays for them.
    ctx.on("tool/after", (payload) => {
      const first = payload.result.content[0];
      if (first?.type === "text" && first.text.length > 50_000) {
        first.text = `${first.text.slice(0, 50_000)}\n… truncated`;
      }
      return payload;
    });
  },
};
```

Setting `payload.deny` short-circuits the call: the reason becomes an `isError`
tool result the model reads and can respond to, rather than an exception. This
is exactly how the permission system works — there is no privileged path.

`loop/pre-step` sees the outgoing `ChatRequest` once per step, and is where you
would add a system-prompt section or rewrite messages.

`ctx.on` returns a disposer and is itself an effect, so a hook installed in
`apply` is removed when the extension unloads. You do not need to track it.

## Observing without interfering

For anything that is not in the request path, listen to events instead — they
cannot stall a turn:

```ts
ctx.on("session/record", (sessionId, record) => {
  if (record.type === "tool-result" && record.result.isError) {
    ctx.logger.warn(`tool failed in ${sessionId}`);
  }
});
```

The full event list is in [architecture.md](architecture.md#events).

## Lifecycle

| Event                                 | What happens                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| App start, or a new directory appears | `scan()` reads the manifest and loads the plugin                                                      |
| `/extension reload <name>`            | Fiber disposed (effects reverted LIFO), module re-imported with a cache-busting query, fiber reloaded |
| `/extension disable <name>`           | Fiber disposed; `enabled: false` written to the manifest                                              |
| `apply` throws                        | Fiber marked `failed`, reason surfaced in the extensions rail; **the app keeps running**              |
| A dependency withdraws                | Fiber unloads and waits, then reloads when it returns                                                 |

A `failed` extension does not take down a turn. That is the point of the fiber
model: the blast radius of a bad extension is the extension.

## Testing an extension

Extensions are plugins, so test them with the kernel directly — no app, no
browser:

```ts
import { Context } from "@cobble/kernel";
import { loopPlugin } from "@cobble/loop";
import extension from "./main.ts";

Deno.test("word_count counts words", async () => {
  const ctx = Context.create();
  ctx.plugin(loopPlugin);
  ctx.plugin(extension);
  await ctx.settle();

  const tool = ctx.tools.get("word_count")!;
  const result = await tool.execute({ path: "./fixture.txt" }, toolContext(ctx));
  assertEquals(result.content[0], { type: "text", text: "3" });

  await ctx.stop();
});
```

`await ctx.settle()` waits for every pending effect, including async `apply`
bodies. Without it you are asserting against a half-loaded kernel.

## Security

**In v1 an extension runs in-process with the app's own permissions.** It can
read and write anything the app can, make network requests, and spawn
processes. The permission system gates what the _model_ does, not what an
extension's own code does.

Practically:

- Install extensions the way you would install a shell script: read it first.
- `extension_create` (the tool the model uses to write extensions) always
  requires your explicit approval, shows the code, and runs
  `validateExtensionCode` first — it must parse, and it must have a default
  export.
- The extensions rail shows every loaded extension, what it registered, and its
  source. Nothing loads invisibly.

Worker-process isolation is on the roadmap; when it lands, the manifest gains a
permissions block and this section changes. Until then, treat an extension as
code you are choosing to run.
