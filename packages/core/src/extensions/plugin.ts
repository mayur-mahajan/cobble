/**
 * Extensions plugin (PLAN.md §8.4).
 *
 * Scans on boot, watches the extensions directory, provides `ctx.extensions`,
 * registers the authoring tools and `/extension`. Errors mark the extension
 * failed and are surfaced — they never crash the app.
 */

import { definePlugin } from "@cobble/kernel";
import { registerTools } from "@cobble/loop";
import { Extensions, type ExtensionService } from "./loader.ts";
import { createExtensionTools } from "./authoring-tools.ts";
import { renderTemplate } from "./manifest.ts";
import { registerCommand } from "../commands/plugin.ts";

declare module "@cobble/kernel" {
  interface Context {
    extensions: ExtensionService;
  }
  interface Events {
    "extension/loaded"(name: string): void;
    "extension/unloaded"(name: string): void;
    "extension/error"(name: string, error: string): void;
  }
}

export interface ExtensionsConfig {
  /** Skip the filesystem watcher (tests drive `scan()` directly). */
  watch?: boolean;
}

export const extensionsPlugin = definePlugin<ExtensionsConfig | undefined>({
  name: "extensions",
  inject: ["paths", "tools", "commands", "permissions"],
  provide: ["extensions"],
  apply: async (ctx, config) => {
    const extensions = new Extensions(ctx, ctx.paths.extensions);
    ctx.provide("extensions", extensions);
    ctx.effect(() => () => extensions.disposeAll(), "loaded extensions");

    registerTools(
      ctx,
      createExtensionTools({ extensions, permissions: ctx.permissions }),
    );

    registerCommand(ctx, {
      name: "extension",
      description: "Manage extensions",
      subcommands: [
        {
          name: "list",
          description: "List installed extensions",
          run: ({ ctx: scoped }) => {
            const all = scoped.extensions.list();
            if (all.length === 0) {
              return Promise.resolve({ kind: "message", text: "No extensions." });
            }
            return Promise.resolve({
              kind: "message",
              text: all.map((e) =>
                `${e.status.padEnd(8)} ${e.name.padEnd(20)} ${e.error ?? e.description}`
              ).join("\n"),
            });
          },
        },
        {
          name: "new",
          description: "Scaffold an extension from the template",
          args: [{ name: "name", description: "Extension name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const name = args[0]!;
            if (scoped.extensions.get(name)) {
              return { kind: "message", text: `"${name}" already exists.` };
            }
            const info = await scoped.extensions.create({
              name,
              description: `The ${name} extension`,
              code: renderTemplate(name),
            });
            return { kind: "message", text: `Created ${info.dir} (${info.status})` };
          },
        },
        {
          name: "reload",
          description: "Re-import an extension",
          args: [{
            name: "name",
            description: "Extension name",
            required: true,
            complete: (_p, scoped) => Promise.resolve(scoped.extensions.list().map((e) => e.name)),
          }],
          run: async ({ args, ctx: scoped }) => {
            const info = await scoped.extensions.reload(args[0]!);
            return {
              kind: "message",
              text: info
                ? `${info.name} ${info.status}${info.error ? ` · ${info.error}` : ""}`
                : `No extension ${args[0]}.`,
            };
          },
        },
        {
          name: "enable",
          description: "Enable an extension",
          args: [{ name: "name", description: "Extension name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const info = await scoped.extensions.enable(args[0]!);
            return {
              kind: "message",
              text: info ? `${info.name} ${info.status}` : `No extension ${args[0]}.`,
            };
          },
        },
        {
          name: "disable",
          description: "Disable an extension without deleting it",
          args: [{ name: "name", description: "Extension name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const info = await scoped.extensions.disable(args[0]!);
            return {
              kind: "message",
              text: info ? `${info.name} ${info.status}` : `No extension ${args[0]}.`,
            };
          },
        },
        {
          name: "remove",
          description: "Delete an extension",
          args: [{ name: "name", description: "Extension name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const removed = await scoped.extensions.remove(args[0]!);
            return {
              kind: "message",
              text: removed ? `Removed ${args[0]}` : `No extension ${args[0]}.`,
            };
          },
        },
      ],
    });

    await extensions.scan();

    if (config?.watch !== false) {
      ctx.effect(() => {
        let watcher: Deno.FsWatcher;
        try {
          watcher = Deno.watchFs(ctx.paths.extensions);
        } catch {
          // The directory may not exist yet; scan() created it if needed.
          return () => {};
        }
        let timer: ReturnType<typeof setTimeout> | undefined;

        (async () => {
          for await (const _event of watcher) {
            clearTimeout(timer);
            timer = setTimeout(() => {
              void extensions.scan().catch((error) =>
                ctx.logger.warn("extension rescan failed", error)
              );
            }, 150);
          }
        })().catch(() => {/* closed during teardown */});

        return () => {
          clearTimeout(timer);
          watcher.close();
        };
      }, "extensions watcher");
    }
  },
});
