#!/usr/bin/env -S deno run -A
/**
 * Layer discipline check (PLAN.md §2, §16).
 *
 * Asserts two things across the workspace:
 *   1. No package imports a package above it in the layer diagram.
 *   2. Cross-package imports go through `mod.ts` only — never at internal files.
 *
 * Run: `deno task layers`
 */

import { walk } from "@std/fs/walk";
import { relative, toFileUrl } from "@std/path";

/** Allowed outbound edges per package. */
const ALLOWED: Record<string, string[]> = {
  kernel: [],
  ai: ["kernel"],
  loop: ["kernel", "ai"],
  core: ["kernel", "ai", "loop"],
  skills: ["kernel", "ai", "loop", "core"],
  agent: ["kernel", "ai", "loop", "core", "skills"],
  desktop: ["kernel", "ai", "loop", "core", "skills", "agent"],
};

/** Where each package's sources live, relative to the repo root. */
const ROOTS: Record<string, string> = {
  kernel: "packages/kernel",
  ai: "packages/ai",
  loop: "packages/loop",
  core: "packages/core",
  skills: "packages/skills",
  agent: "packages/agent",
  desktop: "apps/desktop",
};

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s[\s\S]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

export interface Violation {
  file: string;
  specifier: string;
  reason: string;
}

export async function checkLayers(root: string): Promise<Violation[]> {
  const violations: Violation[] = [];

  for (const [pkg, dir] of Object.entries(ROOTS)) {
    const abs = `${root}/${dir}`;
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(abs);
    } catch {
      continue;
    }
    if (!stat.isDirectory) continue;

    for await (
      const entry of walk(abs, {
        exts: [".ts", ".tsx"],
        skip: [/node_modules/, /[\\/]static[\\/]/, /[\\/]dist[\\/]/],
      })
    ) {
      if (!entry.isFile) continue;
      const source = await Deno.readTextFile(entry.path);
      const file = relative(root, entry.path);

      for (const match of source.matchAll(IMPORT_RE)) {
        const specifier = match[1] ?? match[2];
        if (!specifier) continue;
        if (!specifier.startsWith("@cobble/")) continue;

        const rest = specifier.slice("@cobble/".length);
        const [target, ...sub] = rest.split("/");
        if (!target || target === pkg) continue;

        const allowed = ALLOWED[pkg] ?? [];
        if (!allowed.includes(target)) {
          violations.push({
            file,
            specifier,
            reason: `${pkg} may not import ${target} (allowed: ${allowed.join(", ") || "none"})`,
          });
          continue;
        }
        // Sub-path imports are only permitted for explicitly published entrypoints.
        if (sub.length > 0 && sub[0] !== "testing") {
          violations.push({
            file,
            specifier,
            reason: `cross-package imports must use the package root (or /testing), not internals`,
          });
        }
      }
    }
  }

  return violations;
}

if (import.meta.url === toFileUrl(Deno.execPath()).href || import.meta.main) {
  const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const violations = await checkLayers(root);
  if (violations.length === 0) {
    console.log("layers ok");
    Deno.exit(0);
  }
  for (const v of violations) {
    console.error(`${v.file}: ${v.specifier} — ${v.reason}`);
  }
  console.error(`\n${violations.length} layer violation(s)`);
  Deno.exit(1);
}
