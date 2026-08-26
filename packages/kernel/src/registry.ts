/**
 * Plugin registry (PLAN.md §4.5).
 *
 * Maps a plugin callback to the set of fibers instantiating it, so the UI's
 * plugin inspector can enumerate what is loaded and the kernel can detect a
 * plugin being applied twice under the same parent.
 */

import type { Plugin } from "./types.ts";
import type { Fiber } from "./fiber.ts";

export class Registry {
  private readonly byPlugin = new Map<Plugin<never>, Set<Fiber>>();
  private readonly all = new Set<Fiber>();

  add(fiber: Fiber): void {
    this.all.add(fiber);
    const key = fiber.plugin as Plugin<never>;
    let set = this.byPlugin.get(key);
    if (!set) {
      set = new Set();
      this.byPlugin.set(key, set);
    }
    set.add(fiber);
  }

  delete(fiber: Fiber): void {
    this.all.delete(fiber);
    const key = fiber.plugin as Plugin<never>;
    const set = this.byPlugin.get(key);
    if (!set) return;
    set.delete(fiber);
    if (set.size === 0) this.byPlugin.delete(key);
  }

  /** Fibers instantiating this plugin, in creation order. */
  // deno-lint-ignore no-explicit-any
  get(plugin: Plugin<any>): Fiber[] {
    return [...(this.byPlugin.get(plugin as Plugin<never>) ?? [])];
  }

  // deno-lint-ignore no-explicit-any
  has(plugin: Plugin<any>): boolean {
    return (this.byPlugin.get(plugin as Plugin<never>)?.size ?? 0) > 0;
  }

  /** Every live fiber, root first (insertion order). */
  list(): Fiber[] {
    return [...this.all];
  }

  get size(): number {
    return this.all.size;
  }
}
