/**
 * Cron plugin (PLAN.md §8.5).
 *
 * A run is a headless turn in a fresh session with permissions forced to
 * rules-only: anything that would ask a human is denied instead, because an
 * autonomous run must never block on somebody who is not there.
 */

import { type Context, definePlugin } from "@cobble/kernel";
import { AgentHandle, registerTools } from "@cobble/loop";
import {
  type CronJob,
  type CronService,
  describeSchedule,
  isOneShot,
  Scheduler,
} from "./scheduler.ts";
import { createCronTools } from "./tools.ts";
import { createRecorder } from "../sessions/plugin.ts";
import { registerCommand } from "../commands/plugin.ts";

declare module "@cobble/kernel" {
  interface Context {
    cron: CronService;
  }
  interface Events {
    "cron/completed"(job: CronJob, sessionId: string, status: "ok" | "error"): void;
    "cron/changed"(): void;
  }
}

/** Steps an unattended run may take before it is stopped (§8.5). */
export const CRON_MAX_STEPS = 50;

export interface CronConfig {
  /** Skip arming timers (tests drive `runNow` on a fake clock). */
  autoStart?: boolean;
}

export const cronPlugin = definePlugin<CronConfig | undefined>({
  name: "cron",
  inject: ["kv", "sessions", "tools", "commands", "permissions", "llm", "paths", "settings"],
  provide: ["cron"],
  apply: async (ctx, config) => {
    const scheduler = new Scheduler({
      kv: ctx.kv,
      now: () => new Date(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle),
      onChange: () => ctx.emit("cron/changed"),
      log: (message, error) => error ? ctx.logger.warn(message, error) : ctx.logger.info(message),

      run: async (job) => {
        const model = job.model ?? resolveModel(ctx);
        if (!model) {
          ctx.logger.warn(`scheduled task "${job.name}" has no usable model`);
          return { sessionId: "", status: "error" };
        }

        const session = await ctx.sessions.create({
          profile: job.profile,
          model,
          cwd: job.cwd,
          title: `${job.name} · ${describeSchedule(job.schedule)}`,
        });

        await ctx.sessions.append(session.id, {
          type: "info",
          level: "info",
          text: `Scheduled task "${job.name}" (${describeSchedule(job.schedule)}).`,
        });

        // No human is present: every prompt resolves to deny, and each denial is
        // recorded so the run is auditable afterwards.
        const restore = ctx.permissions.pending();
        void restore;
        ctx.permissions.setAutoAnswer(() => "deny");

        const prompt = {
          role: "user" as const,
          content: [{ type: "text" as const, text: job.prompt }],
        };
        await ctx.sessions.append(session.id, { type: "user", message: prompt });

        const record = createRecorder(ctx.sessions, session.id);
        const agent = new AgentHandle(ctx, {
          model,
          systemPrompt:
            `You are Cobble running an unattended scheduled task named "${job.name}".\n` +
            `Nobody is available to answer questions or approve actions, so anything needing ` +
            `approval will be declined. Work with what you have and report what you did.`,
          tools: ctx.tools.list(),
          cwd: job.cwd,
          sessionId: session.id,
          maxSteps: CRON_MAX_STEPS,
          ask: () => Promise.resolve({ answers: {} }),
        });

        let status: "ok" | "error" = "ok";
        try {
          for await (const event of agent.prompt(prompt.content)) {
            await record(event);
            if (event.type === "turn-end" && event.reason === "error") status = "error";
          }
        } catch (error) {
          status = "error";
          await ctx.sessions.append(session.id, {
            type: "info",
            level: "error",
            text: error instanceof Error ? error.message : String(error),
          });
        } finally {
          ctx.permissions.setAutoAnswer(undefined);
        }

        ctx.emit("cron/completed", job, session.id, status);
        return { sessionId: session.id, status };
      },
    });

    ctx.provide("cron", scheduler);
    // Disposal waits for a fire already under way: the KV closes when the
    // sessions fiber unwinds just after this one, and a half-finished fire
    // would then reject from a timer, where nothing can catch it.
    ctx.effect(() => async () => {
      scheduler.stop();
      await scheduler.settle();
    }, "cron timers");

    registerTools(
      ctx,
      createCronTools({ cron: scheduler, permissions: ctx.permissions, paths: ctx.paths }),
    );

    registerCommand(ctx, {
      name: "cron",
      description: "Manage scheduled tasks",
      subcommands: [
        {
          name: "list",
          description: "List scheduled tasks",
          run: async ({ ctx: scoped }) => {
            const jobs = await scoped.cron.list();
            if (jobs.length === 0) return { kind: "message", text: "No scheduled tasks." };
            return {
              kind: "message",
              text: jobs.map((job) => {
                const next = scoped.cron.nextRun(job);
                const last = job.lastRun ? ` · last ${job.lastRun.status}` : "";
                return `${job.id.slice(-8)}  ${job.enabled ? "on " : "off"}  ${job.name} — ` +
                  `${describeSchedule(job.schedule)}${
                    next ? ` · next ${next.toLocaleString()}` : ""
                  }${last}`;
              }).join("\n"),
            };
          },
        },
        {
          name: "add",
          description: "Add a scheduled task",
          args: [
            { name: "name", description: "Task name", required: true },
            { name: "schedule", description: "Cron expression, e.g. '0 9 * * *'", required: true },
            {
              name: "prompt",
              description: "What the agent should do",
              required: true,
              variadic: true,
            },
          ],
          run: async ({ args, flags, ctx: scoped }) => {
            const [name, schedule, ...rest] = args;
            try {
              const job = await scoped.cron.add({
                name: name!,
                schedule: schedule!,
                prompt: rest.join(" "),
                profile: typeof flags.profile === "string"
                  ? flags.profile
                  : scoped.settings.get().defaultProfile,
                cwd: typeof flags.cwd === "string" ? flags.cwd : scoped.paths.workspace,
                enabled: true,
              });
              return {
                kind: "message",
                text: `Added "${job.name}" — ${describeSchedule(job.schedule)}`,
              };
            } catch (error) {
              return {
                kind: "message",
                text: error instanceof Error ? error.message : String(error),
              };
            }
          },
        },
        {
          name: "remove",
          description: "Delete a scheduled task",
          args: [{ name: "id", description: "Task id", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const job = await findJob(scoped.cron, args[0]!);
            if (!job) return { kind: "message", text: `No task ${args[0]}.` };
            await scoped.cron.remove(job.id);
            return { kind: "message", text: `Removed "${job.name}"` };
          },
        },
        {
          name: "run",
          description: "Run a scheduled task now",
          args: [{ name: "id", description: "Task id", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const job = await findJob(scoped.cron, args[0]!);
            if (!job) return { kind: "message", text: `No task ${args[0]}.` };
            const sessionId = await scoped.cron.runNow(job.id);
            return { kind: "message", text: `Ran "${job.name}" · session ${sessionId.slice(-8)}` };
          },
        },
        {
          name: "enable",
          description: "Enable a scheduled task",
          args: [{ name: "id", description: "Task id", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const job = await findJob(scoped.cron, args[0]!);
            if (!job) return { kind: "message", text: `No task ${args[0]}.` };
            await scoped.cron.update(job.id, { enabled: true });
            return { kind: "message", text: `Enabled "${job.name}"` };
          },
        },
        {
          name: "disable",
          description: "Disable a scheduled task",
          args: [{ name: "id", description: "Task id", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const job = await findJob(scoped.cron, args[0]!);
            if (!job) return { kind: "message", text: `No task ${args[0]}.` };
            await scoped.cron.update(job.id, { enabled: false });
            return { kind: "message", text: `Disabled "${job.name}"` };
          },
        },
      ],
    });

    if (config?.autoStart !== false) await scheduler.start();
  },
});

/**
 * Pick a model for an unattended run: whatever the settings' provider list
 * actually has a key for, else the first catalogued model. Profiles supersede
 * this once they are bound to a job (§10.1).
 */
function resolveModel(ctx: Context): { provider: string; model: string } | undefined {
  const catalog = ctx.llm.catalog;
  const registered = new Set(ctx.llm.listProviders());
  const usable = catalog.list().find((m) => registered.has(m.ref.provider));
  return usable?.ref ?? catalog.list()[0]?.ref;
}

/** Accept a full id or a distinctive suffix, as `/cron list` prints. */
async function findJob(cron: CronService, needle: string): Promise<CronJob | undefined> {
  const jobs = await cron.list();
  return jobs.find((j) => j.id === needle) ??
    jobs.find((j) => j.id.endsWith(needle)) ??
    jobs.find((j) => j.name === needle);
}

export { describeSchedule, isOneShot };
