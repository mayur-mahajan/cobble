/**
 * Cron scheduler (PLAN.md §8.5).
 *
 * `croner` parses the schedule; the timers are ours, one chained `setTimeout`
 * per job through `ctx.effect`, so adding or removing a job at runtime is clean.
 * (`Deno.cron` cannot manage dynamically added/removed jobs — §1.3.)
 */

import { Cron } from "croner";
import { ulid } from "@std/ulid";

export interface CronSchedule {
  /** ISO timestamp for a one-shot run. */
  at: string;
}

export interface CronJob {
  id: string;
  name: string;
  /** A cron expression, or `{ at }` for a one-shot. */
  schedule: string | CronSchedule;
  prompt: string;
  profile: string;
  cwd: string;
  enabled: boolean;
  /** Pin a model; otherwise the runner resolves one from settings (§10.1). */
  model?: { provider: string; model: string };
  lastRun?: { ts: string; sessionId: string; status: "ok" | "error" };
}

export type NewCronJob = Omit<CronJob, "id" | "lastRun">;

export interface CronService {
  add(job: NewCronJob): Promise<CronJob>;
  update(id: string, patch: Partial<CronJob>): Promise<void>;
  remove(id: string): Promise<void>;
  list(): Promise<CronJob[]>;
  get(id: string): Promise<CronJob | undefined>;
  runNow(id: string): Promise<string>;
  /** Next fire time, or undefined for a disabled/expired job. */
  nextRun(job: CronJob): Date | undefined;
  /** Pause every timer without changing any job's `enabled` flag (tray menu). */
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}

const KV_PREFIX = "cron";
/** A job missed while the app was closed still runs if it is this fresh (§8.5). */
export const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Timers cannot be scheduled arbitrarily far out; re-arm at most this far ahead. */
const MAX_TIMER_MS = 12 * 60 * 60 * 1000;

export function isOneShot(schedule: CronJob["schedule"]): schedule is CronSchedule {
  return typeof schedule === "object" && schedule !== null && "at" in schedule;
}

/** Next fire time after `from`, or undefined if there is none. */
export function nextFire(job: CronJob, from: Date): Date | undefined {
  if (!job.enabled) return undefined;
  if (isOneShot(job.schedule)) {
    const at = new Date(job.schedule.at);
    if (Number.isNaN(at.getTime())) return undefined;
    return at > from ? at : undefined;
  }
  try {
    return new Cron(job.schedule).nextRun(from) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Last fire at or before `now`, searched from the edge of the catch-up window.
 *
 * croner's `previousRun()` is instance-stateful — it reports when *that* Cron
 * object last fired, which for a freshly constructed one is never — so the
 * previous occurrence is found by stepping forward instead.
 */
export function previousFire(expression: string, now: Date): Date | undefined {
  let cursor = new Date(now.getTime() - CATCH_UP_WINDOW_MS);
  let previous: Date | undefined;
  try {
    const cron = new Cron(expression);
    // Bounded: a per-minute schedule fires 1440 times inside a 24h window.
    for (let i = 0; i < 2000; i++) {
      const next = cron.nextRun(cursor);
      if (!next || next > now) break;
      previous = next;
      cursor = next;
    }
  } catch {
    return undefined;
  }
  return previous;
}

/** Validate a schedule before it is stored, so a bad expression fails loudly. */
export function validateSchedule(schedule: CronJob["schedule"]): string | undefined {
  if (isOneShot(schedule)) {
    return Number.isNaN(new Date(schedule.at).getTime())
      ? `"${schedule.at}" is not a valid ISO timestamp`
      : undefined;
  }
  try {
    const cron = new Cron(schedule);
    return cron.nextRun() ? undefined : `"${schedule}" never fires`;
  } catch (error) {
    return `"${schedule}" is not a valid cron expression: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
}

/** Plain-language rendering of a schedule, for prompts and the tasks panel. */
export function describeSchedule(schedule: CronJob["schedule"]): string {
  if (isOneShot(schedule)) {
    const at = new Date(schedule.at);
    return Number.isNaN(at.getTime()) ? "at an invalid time" : `once at ${at.toLocaleString()}`;
  }

  const parts = schedule.trim().split(/\s+/);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts.length === 6 ? parts.slice(1) : parts;
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const time = (h: string, m: string) => `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;

  if (minute?.startsWith("*/") && hour === "*") return `every ${minute.slice(2)} minutes`;
  if (minute && hour && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    if (hour === "*") {
      return minute === "*" ? "every minute" : `at :${minute.padStart(2, "0")} every hour`;
    }
    return `daily at ${time(hour, minute)}`;
  }
  if (minute && hour && dayOfWeek && dayOfWeek !== "*" && dayOfMonth === "*") {
    const index = Number(dayOfWeek);
    const label = Number.isInteger(index) ? days[index % 7] : dayOfWeek;
    return `every ${label} at ${time(hour, minute)}`;
  }
  return `on schedule "${schedule}"`;
}

/** Whatever `setTimeout` returns in the host runtime. */
export type TimerHandle = ReturnType<typeof setTimeout>;

export interface SchedulerDeps {
  kv: Deno.Kv;
  /** Execute one job; resolves with the session it produced. */
  run: (job: CronJob) => Promise<{ sessionId: string; status: "ok" | "error" }>;
  now: () => Date;
  setTimer: (fn: () => void, ms: number) => TimerHandle;
  clearTimer: (handle: TimerHandle) => void;
  onChange?: () => void;
  log: (message: string, error?: unknown) => void;
}

export class Scheduler implements CronService {
  private readonly timers = new Map<string, TimerHandle>();
  /**
   * Work a timer started that nobody is awaiting.
   *
   * A fire is several KV round-trips long, so it routinely outlives the tick
   * that began it. Without a handle on it, shutdown closes the KV underneath a
   * fire still in flight and the rejection surfaces as an uncaught
   * `BadResource` — from a timer, so no caller can catch it. `settle()` is that
   * handle, and `stopped` is the backstop for work already past its last check.
   */
  private readonly inFlight = new Set<Promise<void>>();
  private paused = false;
  private stopped = false;

  constructor(private readonly deps: SchedulerDeps) {}

  /**
   * Run `work` as tracked background work.
   *
   * Failures are logged rather than rethrown: this is started from a timer, so
   * a rejection here has no caller to catch it and would take down the process
   * (or, under the test runner, the whole module) instead of one job.
   */
  private track(work: Promise<void>): void {
    const tracked = work
      .catch((error) => this.deps.log("a scheduled task did not complete", error))
      .finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }

  /**
   * Resolve once every fire this scheduler started has finished.
   *
   * A fire re-arms, which can start another, so this drains rather than
   * awaiting one generation. Tests use it instead of sleeping; disposal uses it
   * to keep the KV open until the last write lands.
   */
  async settle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  async list(): Promise<CronJob[]> {
    const jobs: CronJob[] = [];
    for await (const entry of this.deps.kv.list<CronJob>({ prefix: [KV_PREFIX] })) {
      jobs.push(entry.value);
    }
    return jobs.sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(id: string): Promise<CronJob | undefined> {
    return (await this.deps.kv.get<CronJob>([KV_PREFIX, id])).value ?? undefined;
  }

  async add(input: NewCronJob): Promise<CronJob> {
    const problem = validateSchedule(input.schedule);
    if (problem) throw new Error(problem);

    const job: CronJob = { ...input, id: ulid() };
    await this.deps.kv.set([KV_PREFIX, job.id], job);
    this.arm(job);
    this.deps.onChange?.();
    return job;
  }

  async update(id: string, patch: Partial<CronJob>): Promise<void> {
    const existing = await this.get(id);
    if (!existing) return;
    const next = { ...existing, ...patch, id };
    if (patch.schedule) {
      const problem = validateSchedule(next.schedule);
      if (problem) throw new Error(problem);
    }
    await this.deps.kv.set([KV_PREFIX, id], next);
    this.arm(next);
    this.deps.onChange?.();
  }

  async remove(id: string): Promise<void> {
    this.disarm(id);
    await this.deps.kv.delete([KV_PREFIX, id]);
    this.deps.onChange?.();
  }

  nextRun(job: CronJob): Date | undefined {
    if (this.paused) return undefined;
    return nextFire(job, this.deps.now());
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      for (const id of [...this.timers.keys()]) this.disarm(id);
    } else {
      // Resuming reads and may catch up, so it is background work like a fire.
      this.track(this.start());
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  async runNow(id: string): Promise<string> {
    const job = await this.get(id);
    if (!job) throw new Error(`no scheduled task ${id}`);
    return await this.execute(job);
  }

  /** Arm every enabled job and run anything missed inside the catch-up window. */
  async start(): Promise<void> {
    // start/stop is a lifecycle pair: a restart re-arms what stop() halted.
    this.stopped = false;
    for (const job of await this.list()) {
      if (this.paused) return;
      if (await this.catchUp(job)) continue;
      this.arm(job);
    }
  }

  /**
   * A job whose last expected fire is recent enough runs once on boot, so a
   * closed laptop does not silently swallow a daily task.
   */
  private async catchUp(job: CronJob): Promise<boolean> {
    if (!job.enabled) return false;

    const now = this.deps.now();
    const lastRun = job.lastRun ? new Date(job.lastRun.ts) : undefined;

    let expected: Date | undefined;
    if (isOneShot(job.schedule)) {
      const at = new Date(job.schedule.at);
      if (!Number.isNaN(at.getTime()) && at <= now && !job.lastRun) expected = at;
    } else {
      expected = previousFire(job.schedule, now);
    }

    if (!expected) return false;
    if (lastRun && lastRun >= expected) return false;
    if (now.getTime() - expected.getTime() >= CATCH_UP_WINDOW_MS) return false;

    this.deps.log(`catching up scheduled task "${job.name}"`);
    await this.execute(job, "catch-up");
    return false;
  }

  private arm(job: CronJob): void {
    this.disarm(job.id);
    if (this.paused || !job.enabled) return;

    const next = nextFire(job, this.deps.now());
    if (!next) return;

    const delay = Math.max(0, next.getTime() - this.deps.now().getTime());
    // Re-arm in chunks so a far-future job survives clock drift and timer caps.
    const wait = Math.min(delay, MAX_TIMER_MS);
    const handle = this.deps.setTimer(() => {
      this.timers.delete(job.id);
      if (wait < delay) {
        this.track(
          this.get(job.id).then((fresh) => {
            if (fresh && !this.stopped) this.arm(fresh);
          }),
        );
        return;
      }
      this.track(this.fire(job.id));
    }, wait);
    this.timers.set(job.id, handle);
  }

  private disarm(id: string): void {
    const handle = this.timers.get(id);
    if (handle === undefined) return;
    this.deps.clearTimer(handle);
    this.timers.delete(id);
  }

  private async fire(id: string): Promise<void> {
    if (this.stopped) return;
    const job = await this.get(id);
    if (!job || this.stopped) return;
    await this.execute(job);
    if (this.stopped) return;
    const fresh = await this.get(id);
    if (fresh) this.arm(fresh);
  }

  private async execute(
    job: CronJob,
    trigger: "scheduled" | "catch-up" = "scheduled",
  ): Promise<string> {
    void trigger;
    let outcome: { sessionId: string; status: "ok" | "error" };
    try {
      outcome = await this.deps.run(job);
    } catch (error) {
      this.deps.log(`scheduled task "${job.name}" failed`, error);
      outcome = { sessionId: "", status: "error" };
    }

    // The run above can outlast the app. Whoever is tearing down closes the KV
    // as soon as `settle()` returns, so a stopped scheduler stops writing.
    if (this.stopped) return outcome.sessionId;

    const updated: CronJob = {
      ...job,
      lastRun: {
        ts: this.deps.now().toISOString(),
        sessionId: outcome.sessionId,
        status: outcome.status,
      },
      // A one-shot disables itself once it has run (§8.5).
      enabled: isOneShot(job.schedule) ? false : job.enabled,
    };
    await this.deps.kv.set([KV_PREFIX, job.id], updated);
    this.deps.onChange?.();
    return outcome.sessionId;
  }

  /**
   * Cancel every timer (plugin unload).
   *
   * Timers not yet fired simply go away. Work already in flight is told to stop
   * at its next checkpoint — `await settle()` afterwards to know it has.
   */
  stop(): void {
    this.stopped = true;
    for (const id of [...this.timers.keys()]) this.disarm(id);
  }
}
