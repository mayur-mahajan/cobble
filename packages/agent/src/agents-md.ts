/**
 * AGENTS.md project instructions (PLAN.md §10.3).
 *
 * Standard harness behaviour: extra instructions read from `AGENTS.md` files and
 * injected into the system prompt. Concatenated top-down — global first, nearest
 * to the cwd last — so the more specific file wins by being read later.
 *
 * Re-read every step (cheap, and it makes live editing work) behind a short
 * mtime cache.
 */

import { dirname, isAbsolute, join, resolve } from "@std/path";

export const AGENTS_MD_CAP = 40_000;
const MTIME_CACHE_MS = 5_000;

export interface AgentsMdFile {
  path: string;
  content: string;
}

export interface AgentsMdResult {
  /** Assembled block, empty when nothing was found. */
  text: string;
  files: string[];
  truncated: boolean;
}

interface CacheEntry {
  checkedAt: number;
  mtime: number;
  content: string;
}

const cache = new Map<string, CacheEntry>();

/** Clear the mtime cache (tests, and after an explicit reload). */
export function clearAgentsMdCache(): void {
  cache.clear();
}

async function readCached(path: string, now: number): Promise<string | undefined> {
  const cached = cache.get(path);
  if (cached && now - cached.checkedAt < MTIME_CACHE_MS) {
    return cached.content === "" ? undefined : cached.content;
  }

  let mtime = 0;
  try {
    mtime = (await Deno.stat(path)).mtime?.getTime() ?? 0;
  } catch {
    cache.set(path, { checkedAt: now, mtime: 0, content: "" });
    return undefined;
  }

  if (cached && cached.mtime === mtime) {
    cache.set(path, { ...cached, checkedAt: now });
    return cached.content === "" ? undefined : cached.content;
  }

  try {
    const content = await Deno.readTextFile(path);
    cache.set(path, { checkedAt: now, mtime, content });
    return content;
  } catch {
    cache.set(path, { checkedAt: now, mtime: 0, content: "" });
    return undefined;
  }
}

/**
 * Directories to look in: the global `~/.cobble`, then every directory from the
 * filesystem root down to `cwd`, stopping at the `$HOME` boundary so a stray
 * `/AGENTS.md` on a shared machine is not picked up.
 */
export function discoveryChain(cwd: string, home: string, globalDir: string): string[] {
  const dirs: string[] = [globalDir];

  const target = resolve(cwd);
  const boundary = resolve(home);
  const withinHome = target === boundary || target.startsWith(`${boundary}/`) ||
    target.startsWith(`${boundary}\\`);

  const ancestors: string[] = [];
  let cursor = target;
  for (let i = 0; i < 64; i++) {
    ancestors.push(cursor);
    if (withinHome && cursor === boundary) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // Nearest-to-cwd last, so specific instructions are read after general ones.
  dirs.push(...ancestors.reverse());

  // De-duplicate while preserving order.
  const seen = new Set<string>();
  return dirs.filter((dir) => {
    if (!isAbsolute(dir) || seen.has(dir)) return false;
    seen.add(dir);
    return true;
  });
}

/**
 * Read the chain and assemble the block. Over the cap, the *oldest* (most
 * general) files are dropped first, because the nearest file is the one the
 * person most recently meant.
 */
export async function loadAgentsMd(options: {
  cwd: string;
  home: string;
  globalDir: string;
  cap?: number;
  now?: number;
}): Promise<AgentsMdResult> {
  const cap = options.cap ?? AGENTS_MD_CAP;
  const now = options.now ?? Date.now();

  const found: AgentsMdFile[] = [];
  for (const dir of discoveryChain(options.cwd, options.home, options.globalDir)) {
    const path = join(dir, "AGENTS.md");
    const content = await readCached(path, now);
    if (content && content.trim() !== "") found.push({ path, content: content.trim() });
  }

  if (found.length === 0) return { text: "", files: [], truncated: false };

  const sections = found.map((file) => `Instructions from ${file.path}:\n\n${file.content}`);

  let truncated = false;
  while (sections.length > 1 && sections.join("\n\n").length > cap) {
    sections.shift();
    found.shift();
    truncated = true;
  }

  let text = sections.join("\n\n");
  if (text.length > cap) {
    text = `${text.slice(0, cap)}\n\n[truncated at ${cap} characters]`;
    truncated = true;
  } else if (truncated) {
    text = `[earlier AGENTS.md files omitted to fit ${cap} characters]\n\n${text}`;
  }

  return { text, files: found.map((f) => f.path), truncated };
}
