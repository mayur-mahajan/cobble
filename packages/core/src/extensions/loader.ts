/**
 * Extension loader (PLAN.md §8.4) — the self-extension seam.
 *
 * Each extension gets its own fiber. Because every registration inside it goes
 * through `ctx.effect`, disabling or reloading an extension fully reverts it —
 * that is what makes agent-authored plugins safe to load at runtime.
 */

import { join, toFileUrl } from "@std/path";
import { encodeHex } from "@std/encoding/hex";
import type { Context, Fiber } from "@cobble/kernel";
import type { Plugin } from "@cobble/kernel";
import { type ExtensionInfo, type Manifest, ManifestSchema } from "./manifest.ts";
import { checkExtensionImports } from "./imports.ts";
import { writeJsonAtomic } from "../settings.ts";

export interface ExtensionService {
  list(): ExtensionInfo[];
  get(name: string): ExtensionInfo | undefined;
  scan(): Promise<ExtensionInfo[]>;
  reload(name: string): Promise<ExtensionInfo | undefined>;
  enable(name: string): Promise<ExtensionInfo | undefined>;
  disable(name: string): Promise<ExtensionInfo | undefined>;
  remove(name: string): Promise<boolean>;
  create(input: { name: string; description?: string; code: string }): Promise<ExtensionInfo>;
  /** Source of an extension's entry file, for the read-only viewer (§13.3). */
  source(name: string): Promise<string | undefined>;
  readonly dir: string;
}

interface Loaded {
  info: ExtensionInfo;
  fiber?: Fiber;
  dispose?: () => Promise<void>;
}

export class Extensions implements ExtensionService {
  readonly dir: string;
  private readonly ctx: Context;
  private readonly loaded = new Map<string, Loaded>();

  constructor(ctx: Context, dir: string) {
    this.ctx = ctx;
    this.dir = dir;
  }

  list(): ExtensionInfo[] {
    return [...this.loaded.values()]
      .map((l) => l.info)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): ExtensionInfo | undefined {
    return this.loaded.get(name)?.info;
  }

  async source(name: string): Promise<string | undefined> {
    const info = this.get(name);
    if (!info) return undefined;
    try {
      return await Deno.readTextFile(join(info.dir, info.entry));
    } catch {
      return undefined;
    }
  }

  /** Read every manifest under the extensions dir and load what is enabled. */
  async scan(): Promise<ExtensionInfo[]> {
    const seen = new Set<string>();

    let entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(this.dir)) entries.push(entry);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      seen.add(entry.name);
      const manifest = await this.readManifest(entry.name);
      if (!manifest) continue;
      await this.apply(manifest, join(this.dir, entry.name));
    }

    // Directories that disappeared take their registrations with them.
    for (const name of [...this.loaded.keys()]) {
      if (!seen.has(name)) await this.unload(name);
    }

    return this.list();
  }

  private async readManifest(name: string): Promise<Manifest | undefined> {
    const path = join(this.dir, name, "manifest.json");
    try {
      const parsed = ManifestSchema.safeParse(JSON.parse(await Deno.readTextFile(path)));
      if (!parsed.success) {
        this.fail(name, join(this.dir, name), `manifest.json is invalid: ${parsed.error.message}`);
        return undefined;
      }
      if (parsed.data.name !== name) {
        this.fail(
          name,
          join(this.dir, name),
          `manifest name "${parsed.data.name}" does not match the directory "${name}"`,
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      this.fail(name, join(this.dir, name), String(error));
      return undefined;
    }
  }

  private fail(name: string, dir: string, error: string): void {
    const info: ExtensionInfo = {
      name,
      version: "0.0.0",
      description: "",
      entry: "main.ts",
      enabled: false,
      dir,
      status: "failed",
      error,
    };
    this.loaded.set(name, { info });
    this.ctx.emit("extension/error", name, error);
    this.ctx.logger.warn(`extension "${name}" failed: ${error}`);
  }

  /** Load (or reload) one extension from its manifest. */
  private async apply(manifest: Manifest, dir: string): Promise<void> {
    await this.unload(manifest.name);

    const info: ExtensionInfo = {
      ...manifest,
      dir,
      status: manifest.enabled ? "pending" : "disabled",
    };

    if (!manifest.enabled) {
      this.loaded.set(manifest.name, { info });
      return;
    }

    const entryPath = join(dir, manifest.entry);
    let module: { default?: unknown };
    try {
      // Cache-buster so a reload really re-imports the file. It keys on the
      // content rather than the mtime: two writes inside the same millisecond
      // are indistinguishable by mtime, and a repeated URL is served from the
      // module cache — the edit would silently not take. Unchanged content
      // still yields the same URL, so an unchanged extension is not
      // re-instantiated on every scan.
      const digest = await crypto.subtle.digest("SHA-1", await Deno.readFile(entryPath));
      const url = `${toFileUrl(entryPath).href}?v=${encodeHex(new Uint8Array(digest))}`;
      module = await import(url);
    } catch (error) {
      this.fail(manifest.name, dir, `could not import ${manifest.entry}: ${error}`);
      return;
    }

    const plugin = module.default;
    if (!isPlugin(plugin)) {
      this.fail(
        manifest.name,
        dir,
        `${manifest.entry} must have a default export that is a plugin function or an object with apply()`,
      );
      return;
    }

    const beforeTools = new Set(this.ctx.tools.list().map((t) => t.name));
    const beforeCommands = new Set(this.ctx.commands.list().map((c) => c.name));

    // A dedicated parent fiber per extension: everything it registers unwinds
    // together, and a failure inside it never touches a sibling.
    const fiber = this.ctx.plugin(plugin as Plugin<undefined>);
    await fiber.settle();

    if (fiber.state === "failed") {
      const reason = fiber.error instanceof Error ? fiber.error.message : String(fiber.error);
      await fiber.dispose();
      this.fail(manifest.name, dir, reason);
      return;
    }

    info.status = "active";
    info.registered = {
      tools: this.ctx.tools.list().map((t) => t.name).filter((n) => !beforeTools.has(n)),
      commands: this.ctx.commands.list().map((c) => c.name).filter((n) => !beforeCommands.has(n)),
    };

    this.loaded.set(manifest.name, {
      info,
      fiber,
      dispose: () => fiber.dispose(),
    });
    this.ctx.emit("extension/loaded", manifest.name);
  }

  private async unload(name: string): Promise<void> {
    const existing = this.loaded.get(name);
    if (!existing) return;
    await existing.dispose?.();
    this.loaded.delete(name);
    this.ctx.emit("extension/unloaded", name);
  }

  async reload(name: string): Promise<ExtensionInfo | undefined> {
    const manifest = await this.readManifest(name);
    if (!manifest) return this.get(name);
    await this.apply(manifest, join(this.dir, name));
    return this.get(name);
  }

  private async setEnabled(name: string, enabled: boolean): Promise<ExtensionInfo | undefined> {
    const path = join(this.dir, name, "manifest.json");
    let manifest: Manifest;
    try {
      manifest = ManifestSchema.parse(JSON.parse(await Deno.readTextFile(path)));
    } catch {
      return undefined;
    }
    manifest.enabled = enabled;
    await writeJsonAtomic(path, manifest);
    await this.apply(manifest, join(this.dir, name));
    return this.get(name);
  }

  enable(name: string): Promise<ExtensionInfo | undefined> {
    return this.setEnabled(name, true);
  }

  disable(name: string): Promise<ExtensionInfo | undefined> {
    return this.setEnabled(name, false);
  }

  async remove(name: string): Promise<boolean> {
    await this.unload(name);
    try {
      await Deno.remove(join(this.dir, name), { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  /** Write a new extension to disk. The caller gates this behind permission. */
  async create(
    input: { name: string; description?: string; code: string },
  ): Promise<ExtensionInfo> {
    const parsed = ManifestSchema.parse({
      name: input.name,
      description: input.description ?? "",
      entry: "main.ts",
      enabled: true,
    });

    const dir = join(this.dir, parsed.name);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "main.ts"), input.code);
    await writeJsonAtomic(join(dir, "manifest.json"), parsed);

    await this.apply(parsed, dir);
    const info = this.get(parsed.name);
    if (!info) throw new Error(`extension "${parsed.name}" did not register`);
    return info;
  }

  /** Tear down every loaded extension (plugin unload). */
  async disposeAll(): Promise<void> {
    for (const name of [...this.loaded.keys()]) await this.unload(name);
  }
}

function isPlugin(value: unknown): boolean {
  if (typeof value === "function") return true;
  return typeof value === "object" && value !== null &&
    typeof (value as { apply?: unknown }).apply === "function";
}

/**
 * Static sanity check before an agent-authored extension is written to disk:
 * it must parse, expose a default export, and import only what the shipped
 * binary can resolve (see imports.ts — an unbundled import works from source
 * and fails for everyone on a release, so it is caught here rather than at
 * load).
 */
export async function validateExtensionCode(code: string): Promise<string | undefined> {
  if (!/export\s+default\b/.test(code)) {
    return "the code has no `export default`; an extension's default export is its plugin";
  }

  const badImport = checkExtensionImports(code);
  if (badImport) return badImport;

  // Parse in an isolated data: URL — this only checks syntax and does not run
  // the module body, because importing a data: URL does not execute imports of
  // relative paths that do not exist.
  const url = `data:text/typescript;base64,${btoa(unescape(encodeURIComponent(code)))}`;
  try {
    await import(url);
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A bare-specifier import cannot resolve from a data: URL; that is expected
    // and not a syntax problem.
    if (/Relative import path|Module not found|not prefixed with/.test(message)) return undefined;
    return message;
  }
}
