/**
 * File tools: read, write, edit, ls, glob, grep (PLAN.md §7.4).
 *
 * All paths resolve against `tctx.cwd`. Escaping the cwd is not blocked here —
 * the permission layer governs that, so every profile can always operate on
 * files when the user permits it (§10.2).
 */

import { z } from "zod";
import { encodeBase64 } from "@std/encoding/base64";
import { expandGlob } from "@std/fs/expand-glob";
import { relative, resolve } from "@std/path";
import { defineTool, errorResult, type ToolResult } from "@cobble/loop";
import {
  imageMediaType,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  numberLines,
  type ReadTracker,
  resolvePath,
  toolError,
  unifiedDiff,
} from "./shared.ts";

export interface FileToolDeps {
  reads: ReadTracker;
}

const relOrAbs = (cwd: string, path: string) => {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
};

export function createReadTool(deps: FileToolDeps) {
  return defineTool({
    name: "read",
    label: "Read file",
    description:
      "Read a file from disk. Returns numbered lines like `cat -n`. Use offset/limit for large " +
      "files. Images are returned as image content.",
    readOnly: true,
    parameters: z.object({
      path: z.string().describe("File path, absolute or relative to the working directory"),
      offset: z.number().int().min(1).optional().describe("1-based first line to read"),
      limit: z.number().int().positive().optional().describe("How many lines to read"),
    }),
    summarize: (args) => args.path,
    specifier: (args, cwd) => resolvePath(cwd, args.path),
    execute: async ({ path, offset, limit }, tctx): Promise<ToolResult> => {
      const target = resolvePath(tctx.cwd, path);

      const mediaType = imageMediaType(target);
      if (mediaType) {
        try {
          const bytes = await Deno.readFile(target);
          deps.reads.markRead(tctx.sessionId, target);
          return {
            content: [{ type: "image", mediaType, data: encodeBase64(bytes) }],
            detail: { path: target, bytes: bytes.byteLength },
          };
        } catch (error) {
          return toolError(error, target);
        }
      }

      let text: string;
      try {
        text = await Deno.readTextFile(target);
      } catch (error) {
        return toolError(error, target);
      }

      deps.reads.markRead(tctx.sessionId, target);

      if (text === "") {
        return { content: [{ type: "text", text: "(empty file)" }], detail: { path: target } };
      }

      const allLines = text.split("\n");
      const start = (offset ?? 1) - 1;
      const count = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);
      const slice = allLines.slice(start, start + count);

      const notices: string[] = [];
      if (start > 0 || start + slice.length < allLines.length) {
        notices.push(
          `Showing lines ${start + 1}–${start + slice.length} of ${allLines.length}.`,
        );
      }

      let body = numberLines(slice, start + 1);
      const bytes = new TextEncoder().encode(body);
      if (bytes.length > MAX_READ_BYTES) {
        body = new TextDecoder().decode(bytes.slice(0, MAX_READ_BYTES));
        notices.push(`Truncated at ${MAX_READ_BYTES} bytes.`);
      }

      return {
        content: [{
          type: "text",
          text: notices.length ? `${body}\n\n${notices.join(" ")}` : body,
        }],
        detail: { path: target, totalLines: allLines.length },
      };
    },
  });
}

export function createWriteTool(deps: FileToolDeps) {
  return defineTool({
    name: "write",
    label: "Write file",
    description:
      "Create or overwrite a file. An existing file must be read first — this prevents blindly " +
      "discarding content you have not seen.",
    parameters: z.object({
      path: z.string(),
      content: z.string(),
    }),
    summarize: (args) => `${args.path} (+${args.content.split("\n").length} lines)`,
    specifier: (args, cwd) => resolvePath(cwd, args.path),
    execute: async ({ path, content }, tctx): Promise<ToolResult> => {
      const target = resolvePath(tctx.cwd, path);

      let exists = true;
      let before = "";
      try {
        before = await Deno.readTextFile(target);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) exists = false;
        else return toolError(error, target);
      }

      if (exists && !deps.reads.hasRead(tctx.sessionId, target)) {
        return errorResult(
          `${relOrAbs(tctx.cwd, target)} already exists and has not been read in this session. ` +
            `Read it first, then write.`,
        );
      }

      try {
        await Deno.mkdir(resolve(target, ".."), { recursive: true });
        await Deno.writeTextFile(target, content);
      } catch (error) {
        return toolError(error, target);
      }

      deps.reads.markRead(tctx.sessionId, target);
      const lines = content === "" ? 0 : content.split("\n").length;
      return {
        content: [{
          type: "text",
          text: `${exists ? "Updated" : "Created"} ${relOrAbs(tctx.cwd, target)} (${lines} lines)`,
        }],
        detail: {
          path: target,
          created: !exists,
          diff: unifiedDiff(relOrAbs(tctx.cwd, target), before, content),
        },
      };
    },
  });
}

export function createEditTool(deps: FileToolDeps) {
  return defineTool({
    name: "edit",
    label: "Edit file",
    description:
      "Replace an exact string in a file. `oldText` must appear exactly once unless replaceAll " +
      "is set. Prefer this over write for changes to existing files.",
    parameters: z.object({
      path: z.string(),
      oldText: z.string().describe("Exact text to replace, including indentation"),
      newText: z.string(),
      replaceAll: z.boolean().optional(),
    }),
    summarize: (args) => args.path,
    specifier: (args, cwd) => resolvePath(cwd, args.path),
    execute: async ({ path, oldText, newText, replaceAll }, tctx): Promise<ToolResult> => {
      const target = resolvePath(tctx.cwd, path);
      const shown = relOrAbs(tctx.cwd, target);

      let before: string;
      try {
        before = await Deno.readTextFile(target);
      } catch (error) {
        return toolError(error, target);
      }

      if (oldText === newText) {
        return errorResult(`oldText and newText are identical; nothing to do in ${shown}.`);
      }

      const occurrences = before.split(oldText).length - 1;
      if (occurrences === 0) {
        return errorResult(
          `No match in ${shown}. The text was not found — check whitespace and indentation.`,
        );
      }
      if (occurrences > 1 && !replaceAll) {
        return errorResult(
          `${occurrences} matches in ${shown}. Include more surrounding context to make the ` +
            `match unique, or set replaceAll.`,
        );
      }

      const after = replaceAll
        ? before.split(oldText).join(newText)
        : before.replace(oldText, newText);

      try {
        await Deno.writeTextFile(target, after);
      } catch (error) {
        return toolError(error, target);
      }

      deps.reads.markRead(tctx.sessionId, target);
      return {
        content: [{
          type: "text",
          text: `Edited ${shown} (${occurrences} replacement${occurrences === 1 ? "" : "s"})`,
        }],
        detail: {
          path: target,
          replacements: occurrences,
          diff: unifiedDiff(shown, before, after),
        },
      };
    },
  });
}

export const lsTool = defineTool({
  name: "ls",
  label: "List directory",
  description: "List the entries of a directory. Directories are suffixed with /.",
  readOnly: true,
  parameters: z.object({
    path: z.string().optional(),
    depth: z.number().int().min(1).max(5).optional().describe("Recursion depth, default 1"),
  }),
  summarize: (args) => args.path ?? ".",
  specifier: (args, cwd) => resolvePath(cwd, args.path ?? "."),
  execute: async ({ path, depth }, tctx): Promise<ToolResult> => {
    const target = resolvePath(tctx.cwd, path ?? ".");
    const maxDepth = depth ?? 1;
    const lines: string[] = [];

    const walk = async (dir: string, level: number, prefix: string): Promise<void> => {
      const entries: Deno.DirEntry[] = [];
      for await (const entry of Deno.readDir(dir)) entries.push(entry);
      entries.sort((a, b) =>
        a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1
      );

      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        lines.push(`${prefix}${entry.name}${entry.isDirectory ? "/" : ""}`);
        if (entry.isDirectory && level < maxDepth) {
          await walk(resolve(dir, entry.name), level + 1, `${prefix}  `);
        }
      }
    };

    try {
      await walk(target, 1, "");
    } catch (error) {
      return toolError(error, target);
    }

    return {
      content: [{
        type: "text",
        text: lines.length ? `${target}\n${lines.join("\n")}` : `${target}\n(empty)`,
      }],
      detail: { path: target, count: lines.length },
    };
  },
});

export const globTool = defineTool({
  name: "glob",
  label: "Find files",
  description:
    "Find files by glob pattern (e.g. `**/*.ts`). Results are sorted by modification time, " +
    "newest first.",
  readOnly: true,
  parameters: z.object({
    pattern: z.string(),
    path: z.string().optional().describe("Directory to search from, default the working directory"),
  }),
  summarize: (args) => args.pattern,
  execute: async ({ pattern, path }, tctx): Promise<ToolResult> => {
    const root = resolvePath(tctx.cwd, path ?? ".");
    const found: Array<{ path: string; mtime: number }> = [];

    try {
      for await (
        const entry of expandGlob(pattern, {
          root,
          includeDirs: false,
          followSymlinks: false,
          exclude: ["**/node_modules/**", "**/.git/**"],
        })
      ) {
        if (tctx.signal.aborted) break;
        const stat = await Deno.stat(entry.path).catch(() => undefined);
        found.push({ path: entry.path, mtime: stat?.mtime?.getTime() ?? 0 });
        if (found.length >= 500) break;
      }
    } catch (error) {
      return toolError(error, root);
    }

    found.sort((a, b) => b.mtime - a.mtime);
    const list = found.map((f) => relOrAbs(tctx.cwd, f.path));
    return {
      content: [{
        type: "text",
        text: list.length ? list.join("\n") : `No files match ${pattern} under ${root}`,
      }],
      detail: { count: list.length, root },
    };
  },
});
