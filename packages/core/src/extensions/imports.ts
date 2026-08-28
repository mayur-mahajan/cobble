/**
 * What an agent-authored extension is allowed to import (PLAN.md §8.4).
 *
 * A release ships as one compiled binary. `deno compile` welds the module graph
 * in at build time, and the resulting binary neither installs packages nor
 * fetches remote modules — so an extension can only import what the app already
 * imports. Anything else fails at import time (`Module not found`, or
 * `Could not find constraint` for an npm specifier) and the extension loads as
 * `failed`.
 *
 * Running from source hides this. `deno task dev` resolves against the root
 * import map with the network available, so an extension importing
 * `@std/async` works on a developer's machine and is broken for everyone on a
 * release. That divergence is why this list is a static allowlist rather than a
 * probe of the live runtime: the check has to give the same answer in both.
 *
 * The list is *module*-granular, not package-granular — only the exact
 * specifiers the app itself imports are in the graph. `@std/path` resolves;
 * `@std/path/join` does not, though it is the same package. Adding an entry
 * here is therefore not enough to make it importable: something the app links
 * must import it too. `scripts/smoke-binary.ts` loads an extension that imports
 * every entry below against the built binary, so an entry that is not really in
 * the graph fails the build rather than a user's install.
 */

/** Specifiers an extension may import, verified against the built binary. */
export const ALLOWED_IMPORTS: readonly string[] = [
  "zod",
  "@cobble/kernel",
  "@cobble/loop",
  "@cobble/core",
  "@cobble/skills",
  "@cobble/agent",
  "@cobble/ai",
  "@std/path",
  "@std/ulid",
  "@std/yaml",
  "@std/media-types",
  "@std/encoding/hex",
  "@std/encoding/base64",
  "@std/fs/expand-glob",
  "@std/front-matter/yaml",
  "croner",
  "@opentelemetry/api",
];

const ALLOWED = new Set(ALLOWED_IMPORTS);

/**
 * `import … from "x"`, `import "x"`, `export … from "x"`.
 *
 * The character class stops at `;` and at a quote so that `export default
 * { name: "x" }` is not read as an import. Two imports on one line separated by
 * a semicolon are missed; that costs a clear error at load rather than a wrong
 * rejection at authoring time, which is the safer way to be wrong.
 */
const STATIC_IMPORT =
  /(?:^|\n)[ \t]*(?:import[ \t]+[^"';]*?from[ \t]*|import[ \t]*|export[ \t]+[^"';]*?from[ \t]*)["']([^"'\n]+)["']/g;

/** `import("x")` with a literal specifier. */
const DYNAMIC_IMPORT = /\bimport[ \t]*\([ \t]*["']([^"'\n]+)["']/g;

/** Every module specifier the code imports, in source order, deduplicated. */
export function extensionImports(code: string): string[] {
  const found = new Set<string>();
  for (const re of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
    re.lastIndex = 0;
    for (const match of code.matchAll(re)) if (match[1]) found.add(match[1]);
  }
  return [...found];
}

/** Relative paths and `node:` builtins are always fine; the rest is the list. */
export function isAllowedImport(specifier: string): boolean {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return true;
  if (specifier.startsWith("node:")) return true;
  return ALLOWED.has(specifier);
}

/** The near-miss the author probably meant, if there is an obvious one. */
function suggestion(specifier: string): string | undefined {
  const bare = specifier
    .replace(/^(?:npm|jsr):/, "")
    .replace(/@[\^~>=<*\d][^/]*$/, "");
  if (bare !== specifier && ALLOWED.has(bare)) return bare;
  for (const allowed of ALLOWED_IMPORTS) {
    if (bare.startsWith(`${allowed}/`) || allowed.startsWith(`${bare}/`)) return allowed;
  }
  return undefined;
}

/** The list, as one sentence — reused by the tool description and the docs. */
export function allowedImportsSentence(): string {
  return `Imports are limited to: ${ALLOWED_IMPORTS.join(", ")} — plus \`node:\` builtins, ` +
    `relative paths inside the extension, and the \`Deno.*\` globals, which need no import. ` +
    `The app ships as a single binary and cannot download packages at runtime, so anything ` +
    `else fails to load.`;
}

/**
 * Reject imports the shipped binary cannot resolve, before anything is written.
 *
 * Returns `undefined` when every specifier is importable, otherwise a message
 * written for the model that names each offender and what to use instead.
 */
export function checkExtensionImports(code: string): string | undefined {
  const rejected = extensionImports(code).filter((s) => !isAllowedImport(s));
  if (rejected.length === 0) return undefined;

  const detail = rejected.map((specifier) => {
    const alternative = suggestion(specifier);
    return alternative
      ? `"${specifier}" is not bundled with the app — import "${alternative}" instead`
      : `"${specifier}" is not bundled with the app`;
  }).join("; ");

  return `${detail}. ${allowedImportsSentence()}`;
}
