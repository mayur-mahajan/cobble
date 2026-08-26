/**
 * SessionStore (PLAN.md §7.2).
 *
 * JSONL files are the source of truth. Deno KV holds only derived state: the
 * session index (for the sidebar) and each session's current tip. Both can be
 * rebuilt from the files by `scripts/reindex.ts` (§15.2).
 */

import { join, resolve } from "@std/path";
import { ulid } from "@std/ulid";
import {
  addCost,
  addUsage,
  type ChatMessage,
  type Cost,
  type ModelRef,
  type Usage,
} from "@cobble/ai";
import {
  deriveTitle,
  parseRecordLine,
  type RecordInput,
  serializeRecord,
  type SessionInfo,
  type SessionRecord,
} from "./records.ts";
import { project, type Projection } from "./projection.ts";

/** `~/notes` is what a person types; every tool needs it absolute. */
export function expandHome(path: string): string {
  if (path !== "~" && !path.startsWith("~/")) return path;
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  return home ? join(home, path.slice(1)) : path;
}

export interface CreateSessionOptions {
  profile: string;
  model: ModelRef;
  /** Defaults to the paths service's workspace (`~/Cobble`), created on demand. */
  cwd?: string;
  title?: string;
}

export interface SessionStore {
  create(meta: CreateSessionOptions): Promise<SessionInfo>;
  append(sessionId: string, rec: RecordInput): Promise<SessionRecord>;
  read(sessionId: string): Promise<SessionRecord[]>;
  list(opts?: { limit?: number }): Promise<SessionInfo[]>;
  info(sessionId: string): Promise<SessionInfo | undefined>;
  delete(sessionId: string): Promise<void>;
  /** Move the tip for branching or rewinding (§7.2). */
  setTip(sessionId: string, recordId: string): Promise<void>;
  getTip(sessionId: string): Promise<string | undefined>;
  rename(sessionId: string, title: string): Promise<void>;
  /** Lifetime spend per provider, rolled up as records are appended. */
  spend(): Promise<ProviderSpend[]>;
  /** Move the working directory the tools operate in; creates it if absent. */
  setCwd(sessionId: string, cwd: string): Promise<string>;
  project(sessionId: string): Promise<Projection>;
  /** Rebuild the KV index from the JSONL files on disk. */
  reindex(): Promise<number>;
  close(): Promise<void>;
}

const KV_INDEX = "session-index";
const KV_TIP = "session-tip";
const KV_SPEND = "provider-spend";

/** What one provider has cost since Cobble first ran. */
export interface ProviderSpend {
  provider: string;
  cost: Cost;
  usage: Usage;
  /** Assistant messages attributed to this provider. */
  messages: number;
  firstAt: string;
  updatedAt: string;
}

interface IndexEntry {
  id: string;
  title: string;
  profile: string;
  model: ModelRef;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  cost: Cost;
  usage: Usage;
  messageCount: number;
}

export class JsonlSessionStore implements SessionStore {
  private readonly dir: string;
  private readonly kv: Deno.Kv;
  private readonly defaultCwd: string;
  /** One open handle per active session (§15.3). */
  private readonly handles = new Map<string, Deno.FsFile>();
  /** Serialises appends per session so concurrent tools cannot interleave. */
  private readonly writeChain = new Map<string, Promise<unknown>>();

  constructor(options: { dir: string; kv: Deno.Kv; defaultCwd: string }) {
    this.dir = options.dir;
    this.kv = options.kv;
    this.defaultCwd = options.defaultCwd;
  }

  private file(sessionId: string): string {
    return join(this.dir, `${sessionId}.jsonl`);
  }

  private async handle(sessionId: string): Promise<Deno.FsFile> {
    const existing = this.handles.get(sessionId);
    if (existing) return existing;
    await Deno.mkdir(this.dir, { recursive: true });
    const file = await Deno.open(this.file(sessionId), {
      create: true,
      append: true,
      write: true,
    });
    this.handles.set(sessionId, file);
    return file;
  }

  async create(meta: CreateSessionOptions): Promise<SessionInfo> {
    const id = ulid();
    const cwd = meta.cwd ?? this.defaultCwd;
    await Deno.mkdir(cwd, { recursive: true });

    await this.append(id, {
      type: "session-meta",
      profile: meta.profile,
      model: meta.model,
      cwd,
      title: meta.title,
    });

    const info = await this.info(id);
    if (!info) throw new Error(`session ${id} vanished immediately after creation`);
    return info;
  }

  append(sessionId: string, rec: RecordInput): Promise<SessionRecord> {
    // Chain per session: reading the tip and writing must not interleave.
    const previous = this.writeChain.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => this.appendNow(sessionId, rec));
    this.writeChain.set(sessionId, next.catch(() => {}));
    return next;
  }

  private async appendNow(sessionId: string, rec: RecordInput): Promise<SessionRecord> {
    const parentId = (await this.getTip(sessionId)) ?? null;
    const record = {
      v: 1 as const,
      id: ulid(),
      parentId,
      sessionId,
      ts: new Date().toISOString(),
      ...rec,
    } as SessionRecord;

    const file = await this.handle(sessionId);
    await file.write(new TextEncoder().encode(serializeRecord(record)));

    await this.kv.set([KV_TIP, sessionId], record.id);
    await this.updateIndex(sessionId, record);
    return record;
  }

  private async updateIndex(sessionId: string, record: SessionRecord): Promise<void> {
    const entry = (await this.kv.get<IndexEntry>([KV_INDEX, sessionId])).value ?? {
      id: sessionId,
      title: "New session",
      profile: "general",
      model: { provider: "anthropic", model: "claude-sonnet-5" },
      cwd: this.defaultCwd,
      createdAt: record.ts,
      updatedAt: record.ts,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      messageCount: 0,
    };

    entry.updatedAt = record.ts;

    switch (record.type) {
      case "session-meta":
        entry.profile = record.profile;
        entry.model = record.model;
        entry.cwd = record.cwd;
        if (record.title) entry.title = record.title;
        break;
      case "model-change":
        entry.model = record.model;
        break;
      case "cwd-change":
        entry.cwd = record.cwd;
        break;
      case "user":
        entry.messageCount++;
        if (entry.title === "New session") entry.title = deriveTitle([record]);
        break;
      case "assistant":
        entry.messageCount++;
        await this.addSpend(entry.model.provider, record.cost, record.usage, record.ts);
        entry.cost = {
          input: entry.cost.input + record.cost.input,
          output: entry.cost.output + record.cost.output,
          cacheRead: entry.cost.cacheRead + record.cost.cacheRead,
          cacheWrite: entry.cost.cacheWrite + record.cost.cacheWrite,
          total: entry.cost.total + record.cost.total,
        };
        entry.usage = {
          inputTokens: entry.usage.inputTokens + record.usage.inputTokens,
          outputTokens: entry.usage.outputTokens + record.usage.outputTokens,
          cachedInputTokens: entry.usage.cachedInputTokens + record.usage.cachedInputTokens,
          cacheWriteTokens: entry.usage.cacheWriteTokens + record.usage.cacheWriteTokens,
          reasoningTokens: entry.usage.reasoningTokens + record.usage.reasoningTokens,
        };
        break;
      case "summary":
        entry.title = entry.title === "New session" ? deriveTitle([record]) : entry.title;
        break;
      default:
        break;
    }

    await this.kv.set([KV_INDEX, sessionId], entry);
  }

  /**
   * Fold one assistant message into its provider's running total.
   *
   * Kept as a rollup rather than computed on demand: answering "what has this
   * provider cost me" by re-reading every JSONL file would get slower every day
   * the app is used.
   */
  private async addSpend(
    provider: string,
    cost: Cost,
    usage: Usage,
    at: string,
  ): Promise<void> {
    const key = [KV_SPEND, provider];
    const existing = (await this.kv.get<ProviderSpend>(key)).value;
    const next: ProviderSpend = existing
      ? {
        provider,
        cost: addCost(existing.cost, cost),
        usage: addUsage(existing.usage, usage),
        messages: existing.messages + 1,
        firstAt: existing.firstAt,
        updatedAt: at,
      }
      : {
        provider,
        cost: { ...cost },
        usage: { ...usage },
        messages: 1,
        firstAt: at,
        updatedAt: at,
      };
    await this.kv.set(key, next);
  }

  async spend(): Promise<ProviderSpend[]> {
    const out: ProviderSpend[] = [];
    for await (const item of this.kv.list<ProviderSpend>({ prefix: [KV_SPEND] })) {
      if (item.value) out.push(item.value);
    }
    return out.sort((a, b) => b.cost.total - a.cost.total);
  }

  async read(sessionId: string): Promise<SessionRecord[]> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.file(sessionId));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    }

    const records: SessionRecord[] = [];
    for (const line of text.split("\n")) {
      const record = parseRecordLine(line);
      if (record) records.push(record);
    }
    return records;
  }

  async list(opts?: { limit?: number }): Promise<SessionInfo[]> {
    const entries: SessionInfo[] = [];
    for await (const item of this.kv.list<IndexEntry>({ prefix: [KV_INDEX] })) {
      entries.push(item.value);
    }
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return opts?.limit ? entries.slice(0, opts.limit) : entries;
  }

  async info(sessionId: string): Promise<SessionInfo | undefined> {
    return (await this.kv.get<IndexEntry>([KV_INDEX, sessionId])).value ?? undefined;
  }

  async delete(sessionId: string): Promise<void> {
    this.handles.get(sessionId)?.close();
    this.handles.delete(sessionId);
    this.writeChain.delete(sessionId);
    await this.kv.delete([KV_INDEX, sessionId]);
    await this.kv.delete([KV_TIP, sessionId]);
    try {
      await Deno.remove(this.file(sessionId));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  async setTip(sessionId: string, recordId: string): Promise<void> {
    await this.kv.set([KV_TIP, sessionId], recordId);
  }

  async getTip(sessionId: string): Promise<string | undefined> {
    return (await this.kv.get<string>([KV_TIP, sessionId])).value ?? undefined;
  }

  async rename(sessionId: string, title: string): Promise<void> {
    const entry = (await this.kv.get<IndexEntry>([KV_INDEX, sessionId])).value;
    if (!entry) return;
    await this.kv.set([KV_INDEX, sessionId], { ...entry, title });
  }

  /**
   * Move the working directory the tools operate in.
   *
   * Recorded rather than patched into the index, so the transcript says when the
   * folder changed — a tool result that reads oddly is often a directory that
   * moved under it. Relative paths resolve against the current one.
   */
  async setCwd(sessionId: string, cwd: string): Promise<string> {
    const info = await this.info(sessionId);
    const resolved = resolve(info?.cwd ?? this.defaultCwd, expandHome(cwd));
    await Deno.mkdir(resolved, { recursive: true });
    await this.append(sessionId, { type: "cwd-change", cwd: resolved });
    return resolved;
  }

  async project(sessionId: string): Promise<Projection> {
    const records = await this.read(sessionId);
    return project(records, await this.getTip(sessionId));
  }

  /** Rebuild index + tips by scanning every JSONL file (§15.2 recovery drill). */
  async reindex(): Promise<number> {
    for await (const item of this.kv.list({ prefix: [KV_INDEX] })) await this.kv.delete(item.key);
    for await (const item of this.kv.list({ prefix: [KV_TIP] })) await this.kv.delete(item.key);
    // The spend rollup is derived too, and replaying the records rebuilds it.
    for await (const item of this.kv.list({ prefix: [KV_SPEND] })) await this.kv.delete(item.key);

    let count = 0;
    try {
      for await (const entry of Deno.readDir(this.dir)) {
        if (!entry.isFile || !entry.name.endsWith(".jsonl")) continue;
        const sessionId = entry.name.slice(0, -".jsonl".length);
        const records = await this.read(sessionId);
        if (records.length === 0) continue;
        for (const record of records) await this.updateIndex(sessionId, record);
        await this.kv.set([KV_TIP, sessionId], records[records.length - 1]!.id);
        count++;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return count;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.writeChain.values()]);
    for (const file of this.handles.values()) {
      try {
        file.close();
      } catch {
        // already closed
      }
    }
    this.handles.clear();
  }
}

/** Convenience for callers that just want the messages. */
export async function projectMessages(
  store: SessionStore,
  sessionId: string,
): Promise<ChatMessage[]> {
  return (await store.project(sessionId)).messages;
}
