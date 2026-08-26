/**
 * Agent-facing scheduling tools (PLAN.md §8.5).
 *
 * `schedule_task` is permission-gated, and its action summary renders the
 * schedule in plain words — "daily at 09:00", not "0 9 * * *" — because the
 * person approving it should not have to read cron syntax.
 */

import { z } from "zod";
import { defineTool, errorResult, type ToolResult } from "@cobble/loop";
import { type CronService, describeSchedule, validateSchedule } from "./scheduler.ts";
import type { PermissionService } from "../permissions/service.ts";
import type { Paths } from "../paths.ts";

export interface CronToolDeps {
  cron: CronService;
  permissions: PermissionService;
  paths: Paths;
}

export function createCronTools(deps: CronToolDeps) {
  const scheduleTask = defineTool({
    name: "schedule_task",
    label: "Schedule task",
    description:
      "Schedule work to run later, on its own. Give either a cron expression (`schedule`) or a " +
      "single ISO timestamp (`at`). The task runs unattended: nobody will be there to approve " +
      "actions or answer questions, so write the prompt to be self-contained.",
    parameters: z.object({
      name: z.string().min(1).describe("Short human-readable name"),
      schedule: z.string().optional().describe(
        "Cron expression, e.g. '0 9 * * 1' for Mondays at 9",
      ),
      at: z.string().optional().describe("ISO timestamp for a one-time run"),
      prompt: z.string().min(1).describe("What the agent should do when it runs"),
      profile: z.string().optional(),
      cwd: z.string().optional(),
    }),
    summarize: (args) =>
      `${args.name} — ${
        describeSchedule(args.at ? { at: args.at } : (args.schedule ?? "* * * * *"))
      }`,
    specifier: (args) => args.name,
    execute: async (args, tctx): Promise<ToolResult> => {
      if (!args.schedule && !args.at) {
        return errorResult(
          "Give either `schedule` (a cron expression) or `at` (an ISO timestamp).",
        );
      }
      if (args.schedule && args.at) {
        return errorResult("Give `schedule` or `at`, not both.");
      }

      const schedule = args.at ? { at: args.at } : args.schedule!;
      const problem = validateSchedule(schedule);
      if (problem) return errorResult(problem);

      const plain = describeSchedule(schedule);
      const decision = await deps.permissions.request({
        toolName: "schedule_task",
        specifier: args.name,
        summary: `Run "${args.name}" ${plain}, unattended`,
        args,
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") {
        return errorResult(`Declined: "${args.name}" was not scheduled.`);
      }

      const job = await deps.cron.add({
        name: args.name,
        schedule,
        prompt: args.prompt,
        profile: args.profile ?? "general",
        cwd: args.cwd ?? deps.paths.workspace,
        enabled: true,
      });

      const next = deps.cron.nextRun(job);
      return {
        content: [{
          type: "text",
          text: `Scheduled "${job.name}" ${plain}${
            next ? `; first run ${next.toISOString()}` : ""
          }. Task id ${job.id}.`,
        }],
        detail: job,
      };
    },
  });

  const listScheduled = defineTool({
    name: "list_scheduled",
    label: "List tasks",
    description: "List scheduled tasks with their next run time and last result.",
    readOnly: true,
    parameters: z.object({}),
    execute: async (): Promise<ToolResult> => {
      const jobs = await deps.cron.list();
      if (jobs.length === 0) {
        return { content: [{ type: "text", text: "No scheduled tasks." }] };
      }
      const lines = jobs.map((job) => {
        const next = deps.cron.nextRun(job);
        const last = job.lastRun
          ? ` · last run ${job.lastRun.ts} (${job.lastRun.status})`
          : " · never run";
        return `${job.id} — "${job.name}", ${describeSchedule(job.schedule)}${
          job.enabled ? "" : " [disabled]"
        }${next ? ` · next ${next.toISOString()}` : ""}${last}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }], detail: jobs };
    },
  });

  const cancelScheduled = defineTool({
    name: "cancel_scheduled",
    label: "Cancel task",
    description: "Cancel a scheduled task by its id, as reported by list_scheduled.",
    parameters: z.object({ id: z.string().min(1) }),
    summarize: (args) => args.id,
    specifier: (args) => args.id,
    execute: async ({ id }): Promise<ToolResult> => {
      const job = await deps.cron.get(id);
      if (!job) return errorResult(`No scheduled task with id ${id}.`);
      await deps.cron.remove(id);
      return { content: [{ type: "text", text: `Cancelled "${job.name}".` }] };
    },
  });

  return [scheduleTask, listScheduled, cancelScheduled];
}
