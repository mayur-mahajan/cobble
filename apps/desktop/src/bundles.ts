/**
 * Plugin composition (PLAN.md §11.1).
 *
 * Composition is *data*: a bundle is a list, and booting the app is looping over
 * it. Nothing here is privileged — swap a plugin in this list and the capability
 * changes, with no edit to the kernel.
 */

import type { Plugin } from "@cobble/kernel";
import { aiPlugin } from "@cobble/ai";
import { loopPlugin } from "@cobble/loop";
import {
  askPlugin,
  commandsPlugin,
  compactionPlugin,
  coreToolsPlugin,
  credentialsPlugin,
  cronPlugin,
  extensionsPlugin,
  mcpPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
} from "@cobble/core";
import { skillsPlugin } from "@cobble/skills";
import { agentsPlugin } from "@cobble/agent";
import { notificationsPlugin } from "./desktop.ts";

export interface BundleEntry {
  // deno-lint-ignore no-explicit-any
  plugin: Plugin<any>;
  config?: unknown;
}

/**
 * Everything that makes Cobble an agent harness, independent of how it is
 * delivered. `--server` and the desktop shell both start from this.
 *
 * Order matters only for readability: the kernel gates each plugin on its
 * declared `inject`, so a plugin waits for its dependencies wherever it sits.
 */
export const baseBundle: BundleEntry[] = [
  { plugin: pathsPlugin },
  { plugin: settingsPlugin },
  // Secrets go to the OS keychain in the app; tests get the file store.
  { plugin: credentialsPlugin, config: { backend: "keychain" } },
  { plugin: aiPlugin },
  { plugin: loopPlugin },
  { plugin: sessionsPlugin },
  { plugin: permissionsPlugin },
  { plugin: coreToolsPlugin },
  { plugin: askPlugin },
  { plugin: commandsPlugin },
  { plugin: compactionPlugin },
  { plugin: extensionsPlugin },
  { plugin: cronPlugin },
  { plugin: mcpPlugin },
  { plugin: skillsPlugin },
  { plugin: agentsPlugin },
];

/** The desktop delivery vehicle adds OS integration on top (§11.1). */
export const desktopBundle: BundleEntry[] = [
  ...baseBundle,
  { plugin: notificationsPlugin },
];

/** Per-plugin configuration, keyed by the plugin's declared name. */
export type BundleConfig = Record<string, unknown>;

/**
 * Apply a bundle with optional per-plugin config. Composition stays data: a
 * test swaps in a mock provider by naming `ai`, not by editing the list.
 */
export function applyBundle(
  ctx: import("@cobble/kernel").Context,
  bundle: BundleEntry[],
  config: BundleConfig = {},
): void {
  for (const entry of bundle) {
    const name = typeof entry.plugin === "object" ? entry.plugin.name : undefined;
    const override = name ? config[name] : undefined;
    ctx.plugin(entry.plugin, (override ?? entry.config) as never);
  }
}
