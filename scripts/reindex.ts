#!/usr/bin/env -S deno run -A
/**
 * Rebuild the KV indexes from the JSONL files (PLAN.md §15.2).
 *
 * The session log is the source of truth; KV holds only derived state. If the
 * database is lost or corrupted, this reconstructs it — nothing a person said
 * or the agent did is ever only in KV.
 *
 * Run: `deno run -A scripts/reindex.ts [--home path]`
 */

import { join } from "@std/path";
import { JsonlSessionStore, resolvePaths } from "@cobble/core";

if (import.meta.main) {
  const homeIndex = Deno.args.indexOf("--home");
  const home = homeIndex >= 0 ? Deno.args[homeIndex + 1] : undefined;
  const paths = resolvePaths(home);

  console.log(`Reindexing ${paths.sessions}`);

  // A corrupt database is replaced rather than repaired: everything in it is
  // derived, so starting clean is both safe and faster than a repair pass.
  let kv: Deno.Kv;
  try {
    kv = await Deno.openKv(paths.kv);
  } catch (error) {
    console.warn(`KV could not be opened (${error}); starting a fresh database.`);
    await Deno.rename(paths.kv, `${paths.kv}.corrupt-${Date.now()}`).catch(() => {});
    kv = await Deno.openKv(paths.kv);
  }

  const store = new JsonlSessionStore({
    dir: paths.sessions,
    kv,
    defaultCwd: paths.workspace,
  });

  const count = await store.reindex();
  const sessions = await store.list();

  console.log(`Rebuilt ${count} session${count === 1 ? "" : "s"}:`);
  for (const session of sessions.slice(0, 20)) {
    console.log(
      `  ${session.id.slice(-8)}  ${session.profile.padEnd(9)} ` +
        `$${session.cost.total.toFixed(4).padStart(8)}  ${session.title}`,
    );
  }
  if (sessions.length > 20) console.log(`  … and ${sessions.length - 20} more`);

  // Report anything unreadable rather than silently dropping it.
  let unreadable = 0;
  try {
    for await (const entry of Deno.readDir(paths.sessions)) {
      if (!entry.isFile || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(0, -".jsonl".length);
      const records = await store.read(id);
      const raw = await Deno.readTextFile(join(paths.sessions, entry.name));
      const lines = raw.split("\n").filter((line) => line.trim() !== "").length;
      if (records.length < lines) {
        unreadable += lines - records.length;
        console.warn(`  ${entry.name}: ${lines - records.length} unreadable line(s), skipped`);
      }
    }
  } catch {
    // The sessions directory does not exist yet.
  }
  if (unreadable > 0) {
    console.warn(
      `${unreadable} line(s) could not be parsed — usually a crash mid-write, ` +
        `and safely ignored.`,
    );
  }

  await store.close();
  kv.close();
}
