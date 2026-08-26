/** Cron scheduling, catch-up, and the unattended run (PLAN.md §8.5). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin, Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { loopPlugin } from "@cobble/loop";
import {
  CATCH_UP_WINDOW_MS,
  commandsPlugin,
  credentialsPlugin,
  type CronJob,
  cronPlugin,
  describeSchedule,
  nextFire,
  pathsPlugin,
  permissionsPlugin,
  Scheduler,
  sessionsPlugin,
  settingsPlugin,
  validateSchedule,
} from "../mod.ts";

// ── Schedule parsing and description ──────────────────────────────────────────

Deno.test("schedules validate and reject bad expressions", () => {
  assertEquals(validateSchedule("0 9 * * *"), undefined);
  assertEquals(validateSchedule({ at: "2027-01-01T09:00:00Z" }), undefined);
  assert(validateSchedule("not a cron")?.includes("not a valid cron"));
  assert(validateSchedule({ at: "tomorrow" })?.includes("not a valid ISO"));
});

Deno.test("schedules render in plain language for the approval prompt", () => {
  assertEquals(describeSchedule("0 9 * * *"), "daily at 09:00");
  assertEquals(describeSchedule("30 17 * * 5"), "every Friday at 17:30");
  assertEquals(describeSchedule("*/15 * * * *"), "every 15 minutes");
  assertEquals(describeSchedule("0 * * * *"), "at :00 every hour");
  assertStringIncludes(describeSchedule({ at: "2027-01-01T09:00:00Z" }), "once at");
});

Deno.test("nextFire respects enabled and one-shot expiry", () => {
  const base: CronJob = {
    id: "1",
    name: "n",
    schedule: "0 9 * * *",
    prompt: "p",
    profile: "general",
    cwd: "/tmp",
    enabled: true,
  };
  const now = new Date("2026-06-01T08:00:00Z");
  assert(nextFire(base, now));
  assertEquals(nextFire({ ...base, enabled: false }, now), undefined);

  const past: CronJob = { ...base, schedule: { at: "2020-01-01T00:00:00Z" } };
  assertEquals(nextFire(past, now), undefined);
  const future: CronJob = { ...base, schedule: { at: "2030-01-01T00:00:00Z" } };
  assert(nextFire(future, now));
});

// ── Scheduler on a fake clock ─────────────────────────────────────────────────

interface FakeClock {
  scheduler: Scheduler;
  kv: Deno.Kv;
  runs: string[];
  advance: (ms: number) => Promise<void>;
  setNow: (date: Date) => void;
  cleanup: () => Promise<void>;
}

async function fakeClock(startAt = START): Promise<FakeClock> {
  const dir = await Deno.makeTempDir({ prefix: "cobble-cron-" });
  const kv = await Deno.openKv(join(dir, "kv.db"));
  const runs: string[] = [];

  let now = startAt;
  let nextHandle = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();

  const scheduler = new Scheduler({
    kv,
    now: () => now,
    setTimer: ((fn: () => void, ms: number) => {
      const handle = nextHandle++;
      timers.set(handle, { fireAt: now.getTime() + ms, fn });
      return handle as unknown as ReturnType<typeof setTimeout>;
    }) as never,
    clearTimer: ((handle: number) => {
      timers.delete(handle);
    }) as never,
    log: () => {},
    run: (job) => {
      runs.push(job.name);
      return Promise.resolve({ sessionId: `sess-${runs.length}`, status: "ok" as const });
    },
  });

  return {
    scheduler,
    kv,
    runs,
    setNow: (date) => {
      now = date;
    },
    // Step in chunks, because the scheduler deliberately re-arms far-future
    // jobs in ≤12h slices; jumping the clock in one leap would skip the chain.
    advance: async (ms) => {
      const target = now.getTime() + ms;
      const CHUNK = 6 * 60 * 60 * 1000;
      while (now.getTime() < target) {
        now = new Date(Math.min(now.getTime() + CHUNK, target));
        for (let i = 0; i < 20; i++) {
          const due = [...timers.entries()]
            .filter(([, t]) => t.fireAt <= now.getTime())
            .sort((a, b) => a[1].fireAt - b[1].fireAt);
          for (const [handle, timer] of due) {
            timers.delete(handle);
            timer.fn();
          }
          await new Promise((r) => setTimeout(r, 5));
          if (![...timers.values()].some((t) => t.fireAt <= now.getTime())) break;
        }
      }
    },
    cleanup: async () => {
      scheduler.stop();
      kv.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

/**
 * Cron expressions are evaluated in *local* time, so the fixtures derive theirs
 * from the fake clock rather than hard-coding a UTC hour. Without this the
 * suite passes or fails depending on the machine's timezone.
 */
const dailyAt = (date: Date) => `${date.getMinutes()} ${date.getHours()} * * *`;
const weeklyAt = (date: Date) => `${date.getMinutes()} ${date.getHours()} * * ${date.getDay()}`;

const START = new Date("2026-06-01T08:00:00Z");
const HOUR = 60 * 60 * 1000;
const FIRE_AT = new Date(START.getTime() + HOUR);

const job = (over: Partial<CronJob> = {}) => ({
  name: "daily report",
  schedule: dailyAt(FIRE_AT),
  prompt: "Write the report",
  profile: "general",
  cwd: "/tmp",
  enabled: true,
  ...over,
});

Deno.test("a job fires when its time arrives, then re-arms", async () => {
  const c = await fakeClock();
  try {
    await c.scheduler.add(job());
    assertEquals(c.runs, []);

    await c.advance(2 * HOUR); // past the fire, one hour out
    assertEquals(c.runs, ["daily report"]);

    await c.advance(24 * HOUR);
    assertEquals(c.runs.length, 2, "the job re-armed for the next day");
  } finally {
    await c.cleanup();
  }
});

Deno.test("a one-shot disables itself after running", async () => {
  const c = await fakeClock();
  try {
    const created = await c.scheduler.add(
      job({ name: "once", schedule: { at: FIRE_AT.toISOString() } }),
    );
    await c.advance(2 * HOUR);
    assertEquals(c.runs, ["once"]);

    const after = await c.scheduler.get(created.id);
    assertEquals(after?.enabled, false);
    assertEquals(after?.lastRun?.status, "ok");

    await c.advance(48 * HOUR);
    assertEquals(c.runs.length, 1, "a disabled one-shot never fires again");
  } finally {
    await c.cleanup();
  }
});

Deno.test("a disabled job never fires", async () => {
  const c = await fakeClock();
  try {
    await c.scheduler.add(job({ enabled: false }));
    await c.advance(48 * HOUR);
    assertEquals(c.runs, []);
  } finally {
    await c.cleanup();
  }
});

Deno.test("removing a job disarms its timer", async () => {
  const c = await fakeClock();
  try {
    const created = await c.scheduler.add(job());
    await c.scheduler.remove(created.id);
    await c.advance(48 * HOUR);
    assertEquals(c.runs, []);
  } finally {
    await c.cleanup();
  }
});

Deno.test("a job missed while the app was closed runs once on boot", async () => {
  const c = await fakeClock();
  try {
    // Register while the "app" is running, then jump past the fire as if the
    // machine had been asleep across it.
    const created = await c.scheduler.add(job());
    c.scheduler.stop();
    c.setNow(new Date(FIRE_AT.getTime() + 2 * HOUR));

    await c.scheduler.start();
    assertEquals(c.runs, ["daily report"]);

    const after = await c.scheduler.get(created.id);
    assert(after?.lastRun, "the catch-up run is recorded");
  } finally {
    await c.cleanup();
  }
});

Deno.test("a job missed by more than the catch-up window is skipped", async () => {
  // A weekly job, so there genuinely is no recent fire to catch up on. (A daily
  // job always has one inside the window — that is what the window is for.)
  const c = await fakeClock();
  try {
    await c.scheduler.add(job({ schedule: weeklyAt(FIRE_AT) }));
    c.scheduler.stop();
    // Three days on: the weekly fire is well past the 24h window.
    c.setNow(new Date(FIRE_AT.getTime() + CATCH_UP_WINDOW_MS + 2 * HOUR));

    await c.scheduler.start();
    assertEquals(c.runs, []);
  } finally {
    await c.cleanup();
  }
});

Deno.test("pausing stops every timer and resuming re-arms", async () => {
  const c = await fakeClock();
  try {
    await c.scheduler.add(job());
    c.scheduler.setPaused(true);
    await c.advance(48 * HOUR);
    assertEquals(c.runs, []);

    c.scheduler.setPaused(false);
    await new Promise((r) => setTimeout(r, 0));
    await c.advance(24 * HOUR);
    assert(c.runs.length >= 1);
  } finally {
    await c.cleanup();
  }
});

Deno.test("CRUD round-trips through KV", async () => {
  const c = await fakeClock();
  try {
    const created = await c.scheduler.add(job());
    assertEquals((await c.scheduler.list()).length, 1);

    await c.scheduler.update(created.id, { name: "renamed", enabled: false });
    const updated = await c.scheduler.get(created.id);
    assertEquals(updated?.name, "renamed");
    assertEquals(updated?.enabled, false);
    assertEquals(updated?.prompt, "Write the report");

    await c.scheduler.remove(created.id);
    assertEquals(await c.scheduler.list(), []);
  } finally {
    await c.cleanup();
  }
});

Deno.test("adding an invalid schedule is refused", async () => {
  const c = await fakeClock();
  try {
    let threw = false;
    try {
      await c.scheduler.add(job({ schedule: "nonsense" }));
    } catch (error) {
      threw = true;
      assertStringIncludes(String(error), "not a valid cron");
    }
    assert(threw);
    assertEquals(await c.scheduler.list(), []);
  } finally {
    await c.cleanup();
  }
});

// ── The unattended run ────────────────────────────────────────────────────────

async function runHarness(steps: ScriptedStep[]) {
  const home = await Deno.makeTempDir({ prefix: "cobble-cron-run-" });
  const ctx = Context.create();
  const provider = new MockProvider(steps);

  ctx.plugin(pathsPlugin, { home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(commandsPlugin);
  ctx.plugin(cronPlugin, { autoStart: false });
  await ctx.settle();
  ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));

  return {
    ctx,
    provider,
    home,
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

Deno.test("an unattended run denies anything that would need a human", async () => {
  const h = await runHarness([
    {
      parts: [{
        kind: "tool-call",
        toolName: "write",
        args: { path: "out.txt", content: "hi" },
        toolCallId: "c1",
      }],
    },
    { parts: [{ kind: "text", text: "I could not write the file." }] },
  ]);
  try {
    // Register a write tool so the scripted call has something to hit.
    const { coreToolsPlugin } = await import("../mod.ts");
    h.ctx.plugin(coreToolsPlugin);
    await h.ctx.settle();

    const completed: Array<{ status: string; sessionId: string }> = [];
    h.ctx.on("cron/completed", (_job, sessionId, status) => completed.push({ status, sessionId }));

    const created = await h.ctx.cron.add({
      name: "nightly",
      schedule: "0 3 * * *",
      prompt: "Write out.txt",
      profile: "general",
      cwd: join(h.home, "work"),
      enabled: true,
      model: { provider: "mock", model: "mock-model" },
    });

    const sessionId = await h.ctx.cron.runNow(created.id);
    assert(sessionId);
    assertEquals(completed.length, 1);
    assertEquals(completed[0]?.status, "ok");

    const records = await h.ctx.sessions.read(sessionId);
    // The permission was asked for, auto-denied, and both are on the record.
    const answer = records.find((r) => r.type === "permission-answer");
    assert(answer, "the denial must be recorded for audit");
    assertEquals((answer as { decision: string }).decision, "deny");

    const toolResult = records.find((r) => r.type === "tool-result");
    assertEquals((toolResult as { result: { isError?: boolean } }).result.isError, true);

    // The file was never written.
    let exists = true;
    try {
      await Deno.stat(join(h.home, "work", "out.txt"));
    } catch {
      exists = false;
    }
    assertEquals(exists, false);

    // The run is labelled in the session, so the inbox can explain itself.
    const info = records.find((r) => r.type === "info");
    assertStringIncludes((info as { text: string }).text, "nightly");
  } finally {
    await h.cleanup();
  }
});

Deno.test("schedule_task is permission-gated and speaks plain language", async () => {
  const h = await runHarness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const summaries: string[] = [];
    h.ctx.permissions.setAutoAnswer((req) => {
      summaries.push(req.summary);
      return "allow-once";
    });

    const tool = h.ctx.tools.get("schedule_task");
    assert(tool);
    const result = await tool.execute(
      {
        name: "weekly digest",
        schedule: "0 8 * * 1",
        prompt: "Summarise the week",
      } as never,
      {
        toolCallId: "t1",
        turnId: "turn-1",
        signal: new AbortController().signal,
        cwd: "/tmp",
        sessionId: "",
        ctx: h.ctx,
        onProgress: () => {},
        ask: () => Promise.reject(new Error("no ask")),
      },
    );

    assertEquals(result.isError, undefined);
    assertStringIncludes(summaries[0]!, "every Monday at 08:00");
    assertStringIncludes(summaries[0]!, "unattended");
    assertEquals((await h.ctx.cron.list()).length, 1);
  } finally {
    await h.cleanup();
  }
});

Deno.test("/cron list, add, and remove work end to end", async () => {
  const h = await runHarness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const empty = await h.ctx.commands.execute("/cron list", "s1");
    assert(empty.kind === "message");
    assertStringIncludes(empty.text, "No scheduled tasks");

    const added = await h.ctx.commands.execute(
      `/cron add standup "0 9 * * 1-5" Write the standup note`,
      "s1",
    );
    assert(added.kind === "message");
    assertStringIncludes(added.text, "standup");

    const listed = await h.ctx.commands.execute("/cron list", "s1");
    assert(listed.kind === "message");
    assertStringIncludes(listed.text, "standup");

    const jobs = await h.ctx.cron.list();
    const removed = await h.ctx.commands.execute(`/cron remove ${jobs[0]!.id}`, "s1");
    assert(removed.kind === "message");
    assertEquals((await h.ctx.cron.list()).length, 0);
  } finally {
    await h.cleanup();
  }
});
