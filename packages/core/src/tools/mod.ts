/**
 * Built-in tools plugin (PLAN.md §7.4).
 *
 * `read`, `write`, `edit`, `ls`, `glob`, and `grep` are part of the locked base
 * capability set (§10.2) — every profile has them. `shell` and `fetch` register
 * here too; whether a profile *may* use them is a permission question, never a
 * registration question.
 */

import { definePlugin } from "@cobble/kernel";
import { type AnyToolDef, registerTools } from "@cobble/loop";
import { ReadTracker } from "./shared.ts";
import { createEditTool, createReadTool, createWriteTool, globTool, lsTool } from "./files.ts";
import { grepTool } from "./grep.ts";
import { shellTool } from "./shell.ts";
import { fetchTool } from "./fetch.ts";

export const coreToolsPlugin = definePlugin({
  name: "core-tools",
  inject: ["tools", "permissions", "paths"],
  apply: (ctx) => {
    // Shared per-session record of which files have been read, so `write` can
    // refuse a blind overwrite (§7.4).
    const reads = new ReadTracker();
    ctx.effect(() => () => reads.clear(), "read tracker");

    // Forget a session's read set when the session goes away.
    ctx.on("session/deleted", (sessionId) => reads.clear(sessionId));

    const deps = { reads };
    const tools: AnyToolDef[] = [
      createReadTool(deps),
      createWriteTool(deps),
      createEditTool(deps),
      lsTool,
      globTool,
      grepTool,
      shellTool,
      fetchTool,
    ];

    registerTools(ctx, tools);
  },
});

export { createEditTool, createReadTool, createWriteTool, globTool, lsTool } from "./files.ts";
export { grepTool, parseGitignore } from "./grep.ts";
export { shellTool } from "./shell.ts";
export { fetchTool, htmlToText } from "./fetch.ts";
export { imageMediaType, numberLines, ReadTracker, resolvePath, unifiedDiff } from "./shared.ts";
