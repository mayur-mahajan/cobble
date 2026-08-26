/** Helpers shared by the built-in tools (PLAN.md §7.4). */

import { isAbsolute, join, normalize, resolve } from "@std/path";
import { errorResult, type ToolResult } from "@cobble/loop";

export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 50 * 1024;
export const MAX_SHELL_BYTES = 30 * 1024;
export const MAX_FETCH_BYTES = 100 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function imageMediaType(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return undefined;
  return IMAGE_TYPES[path.slice(dot).toLowerCase()];
}

/** Expand `~`, then resolve against the session cwd. */
export function resolvePath(cwd: string, path: string): string {
  let candidate = path;
  if (candidate === "~" || candidate.startsWith("~/")) {
    const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
    candidate = candidate === "~" ? home : join(home, candidate.slice(2));
  }
  return isAbsolute(candidate) ? normalize(candidate) : resolve(cwd, candidate);
}

export function notFound(path: string): ToolResult {
  return errorResult(`No such file: ${path}`);
}

export function toolError(error: unknown, path?: string): ToolResult {
  if (error instanceof Deno.errors.NotFound && path) return notFound(path);
  if (error instanceof Deno.errors.PermissionDenied) {
    return errorResult(`Permission denied${path ? `: ${path}` : ""}`);
  }
  if (error instanceof Deno.errors.IsADirectory && path) {
    return errorResult(`${path} is a directory; use ls`);
  }
  return errorResult(error instanceof Error ? error.message : String(error));
}

/** `cat -n` style numbering, used by `read` and by `edit`'s diff detail. */
export function numberLines(lines: string[], startLine = 1): string {
  const width = String(startLine + lines.length - 1).length;
  return lines
    .map((line, i) => `${String(startLine + i).padStart(width, " ")}\t${line}`)
    .join("\n");
}

export function truncateTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const kept = new TextDecoder().decode(bytes.slice(bytes.length - maxBytes));
  return { text: kept, truncated: true };
}

export function truncateHead(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const kept = new TextDecoder().decode(bytes.slice(0, maxBytes));
  return { text: kept, truncated: true };
}

/** Per-session set of files the model has read — the blind-overwrite guard. */
export class ReadTracker {
  private readonly bySession = new Map<string, Set<string>>();

  markRead(sessionId: string | undefined, path: string): void {
    const key = sessionId ?? "-";
    const set = this.bySession.get(key) ?? new Set<string>();
    set.add(path);
    this.bySession.set(key, set);
  }

  hasRead(sessionId: string | undefined, path: string): boolean {
    return this.bySession.get(sessionId ?? "-")?.has(path) ?? false;
  }

  clear(sessionId?: string): void {
    if (sessionId) this.bySession.delete(sessionId);
    else this.bySession.clear();
  }
}

/** A minimal unified diff for the `edit` tool's UI detail (§12.2). */
export function unifiedDiff(
  path: string,
  before: string,
  after: string,
  contextLines = 3,
): string {
  const a = before.split("\n");
  const b = after.split("\n");

  // Longest common subsequence over lines; files here are edit-sized, so the
  // quadratic table is fine and keeps the output minimal and exact.
  const lcs: number[][] = Array.from(
    { length: a.length + 1 },
    () => new Array(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j]
        ? lcs[i + 1]![j + 1]! + 1
        : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  type Op = { kind: " " | "-" | "+"; text: string; aIndex: number; bIndex: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i]!, aIndex: i++, bIndex: j++ });
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ kind: "-", text: a[i]!, aIndex: i++, bIndex: j });
    } else {
      ops.push({ kind: "+", text: b[j]!, aIndex: i, bIndex: j++ });
    }
  }
  while (i < a.length) ops.push({ kind: "-", text: a[i]!, aIndex: i++, bIndex: j });
  while (j < b.length) ops.push({ kind: "+", text: b[j]!, aIndex: i, bIndex: j++ });

  const changed = ops.map((op) => op.kind !== " ");
  const keep = ops.map((_, index) =>
    changed.slice(Math.max(0, index - contextLines), index + contextLines + 1).some(Boolean)
  );

  const out: string[] = [`--- ${path}`, `+++ ${path}`];
  let index = 0;
  while (index < ops.length) {
    if (!keep[index]) {
      index++;
      continue;
    }
    const start = index;
    while (index < ops.length && keep[index]) index++;
    const hunk = ops.slice(start, index);
    const aStart = (hunk[0]?.aIndex ?? 0) + 1;
    const bStart = (hunk[0]?.bIndex ?? 0) + 1;
    const aCount = hunk.filter((op) => op.kind !== "+").length;
    const bCount = hunk.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.text}`);
  }

  return out.length > 2 ? out.join("\n") : `--- ${path}\n+++ ${path}\n(no changes)`;
}
