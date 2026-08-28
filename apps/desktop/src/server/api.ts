/**
 * REST API (PLAN.md §11.2).
 *
 * CRUD reads and the few writes that are not conversational. Everything that
 * streams goes over the WebSocket instead.
 */

import type { Context } from "@cobble/kernel";
import { BASE_TOOLS } from "@cobble/agent";
import { chooseFolder, describeSchedule, DialogUnavailable, estimateTokens } from "@cobble/core";
import { availableModels, configuredProviders } from "@cobble/ai";
import { AttachmentUnavailable, fetchDropped } from "./attachments.ts";
import {
  type AgentsResponse,
  type CommandsResponse,
  type CompleteRequest,
  type CompleteResponse,
  type CreateSessionRequest,
  type CronResponse,
  type ExtensionsResponse,
  type McpStatusResponse,
  type MetaResponse,
  type ModelsResponse,
  PROTOCOL_VERSION,
  type RecordsResponse,
  type SessionsResponse,
  type SettingsResponse,
  type SkillsResponse,
  type SpendResponse,
  toWireCommand,
} from "./protocol.ts";

export interface ApiOptions {
  ctx: Context;
  version: string;
  desktop: boolean;
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const notFound = (what: string): Response => json({ error: `${what} not found` }, 404);
const badRequest = (message: string): Response => json({ error: message }, 400);

/** Route one `/api/*` request. Returns undefined when nothing matches. */
export async function handleApi(
  request: Request,
  url: URL,
  options: ApiOptions,
): Promise<Response | undefined> {
  const { ctx } = options;
  const path = url.pathname.replace(/^\/api\/?/, "");
  const segments = path.split("/").filter(Boolean);
  const method = request.method.toUpperCase();

  // ── meta ────────────────────────────────────────────────────────────────
  if (segments[0] === "meta" && method === "GET") {
    const body: MetaResponse = {
      name: "Cobble",
      version: options.version,
      protocol: PROTOCOL_VERSION,
      home: ctx.paths.home,
      workspace: ctx.paths.workspace,
      userHome: Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "",
      desktop: options.desktop,
    };
    return json(body);
  }

  // ── sessions ────────────────────────────────────────────────────────────
  if (segments[0] === "sessions") {
    if (segments.length === 1 && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const body: SessionsResponse = { sessions: await ctx.sessions.list({ limit }) };
      return json(body);
    }

    if (segments.length === 1 && method === "POST") {
      const input = await readJson<CreateSessionRequest>(request);
      const profile = input.profile ?? ctx.settings.get().defaultProfile;
      const resolved = ctx.agents.get(profile);

      // A profile ships pointing at a model whose provider the person may never
      // configure. Starting a session on it guarantees the first turn fails, so
      // an unreachable choice falls back to something that can actually run.
      const available = availableModels(ctx.llm.catalog, {
        credentials: await ctx.credentials.list(),
        compat: ctx.settings.get().providers.compat,
        registered: ctx.llm.listProviders(),
      });
      const reachable = (ref: { provider: string; model: string } | undefined) =>
        ref && available.some((m) => m.ref.provider === ref.provider && m.ref.model === ref.model)
          ? ref
          : undefined;

      const model = reachable(input.model) ?? reachable(resolved?.model) ?? available[0]?.ref ??
        input.model ?? resolved?.model;
      if (!model) return badRequest("no models are configured");

      const info = await ctx.sessions.create({
        profile,
        model,
        cwd: input.cwd,
        title: input.title,
      });
      return json(info, 201);
    }

    const sessionId = segments[1];
    if (!sessionId) return notFound("session");

    if (segments.length === 2 && method === "DELETE") {
      await ctx.sessions.delete(sessionId);
      return json({ ok: true });
    }

    if (segments[2] === "cwd" && method === "PUT") {
      const input = await readJson<{ cwd: string }>(request);
      if (!input.cwd?.trim()) return badRequest("a folder is required");
      try {
        return json({ cwd: await ctx.sessions.setCwd(sessionId, input.cwd.trim()) });
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : "could not use that folder");
      }
    }

    if (segments.length === 2 && method === "PATCH") {
      const input = await readJson<{ title?: string; tipRecordId?: string }>(request);
      if (input.title) await ctx.sessions.rename(sessionId, input.title);
      if (input.tipRecordId) await ctx.sessions.setTip(sessionId, input.tipRecordId);
      return json({ ok: true });
    }

    if (segments[2] === "records" && method === "GET") {
      const records = await ctx.sessions.read(sessionId);
      if (records.length === 0 && !(await ctx.sessions.info(sessionId))) {
        return notFound("session");
      }
      const projection = await ctx.sessions.project(sessionId);
      const window = projection.model ? ctx.llm.catalog.contextWindow(projection.model) : undefined;
      const body: RecordsResponse = {
        sessionId,
        records,
        model: projection.model,
        usage: projection.usage,
        cost: projection.totalCost,
        contextRatio: window ? Math.min(1, estimateTokens(projection.messages) / window) : 0,
      };
      return json(body);
    }
  }

  // ── agents ──────────────────────────────────────────────────────────────
  if (segments[0] === "agents") {
    if (segments.length === 1 && method === "GET") {
      const body: AgentsResponse = {
        profiles: ctx.agents.list(),
        invalid: ctx.agents.invalid(),
        baseTools: [...BASE_TOOLS],
        defaultProfile: ctx.settings.get().defaultProfile,
      };
      return json(body);
    }

    const name = segments[1];
    if (name && segments[2] === "resolved" && method === "GET") {
      const resolved = ctx.agents.resolve(name);
      return resolved ? json({ resolved }) : notFound("profile");
    }

    if (name && method === "PUT") {
      const input = await readJson<Record<string, unknown> & { promptBody?: string }>(request);
      try {
        const info = ctx.agents.get(name)
          ? await ctx.agents.update(name, input as never)
          : await ctx.agents.create(input as never, input.promptBody ?? "");
        return json(info);
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : String(error));
      }
    }

    if (name && method === "DELETE") {
      return json({ ok: await ctx.agents.remove(name) });
    }
  }

  // ── skills ──────────────────────────────────────────────────────────────
  if (segments[0] === "skills") {
    if (segments.length === 1 && method === "GET") {
      const body: SkillsResponse = {
        skills: ctx.skills.list(),
        problems: ctx.skills.problems(),
      };
      return json(body);
    }
    const name = segments[1];
    if (name && method === "GET") {
      const meta = ctx.skills.get(name);
      const body = ctx.skills.readBody(name);
      return meta ? json({ meta, body }) : notFound("skill");
    }
    if (name && method === "DELETE") {
      try {
        return json({ ok: await ctx.skills.remove(name) });
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : String(error));
      }
    }
  }

  // ── native dialogs ──────────────────────────────────────────────────────
  // The picker opens on the machine running the server. That is the desktop
  // app's own machine; a remote `--server` client gets the typed-path fallback.
  if (segments[0] === "dialog" && segments[1] === "folder" && method === "POST") {
    if (!options.desktop) return json({ supported: false }, 501);
    const input = await readJson<{ startIn?: string }>(request)
      .catch(() => ({} as { startIn?: string }));
    try {
      const path = await chooseFolder({ startIn: input.startIn });
      return json({ supported: true, path: path ?? null });
    } catch (error) {
      if (error instanceof DialogUnavailable) {
        return json({ supported: false, reason: error.message }, 501);
      }
      throw error;
    }
  }

  // A drop gives the page a URL it cannot read itself: `file://` is off-limits
  // from an http origin, and a remote image is subject to CORS (§12.4).
  if (segments[0] === "attachments" && segments[1] === "fetch" && method === "POST") {
    const input = await readJson<{ url?: string }>(request);
    if (!input.url) return badRequest("url is required");
    try {
      const attachment = await fetchDropped(input.url);
      return new Response(attachment.bytes as BodyInit, {
        headers: {
          "content-type": attachment.mediaType,
          "x-attachment-name": encodeURIComponent(attachment.name),
        },
      });
    } catch (error) {
      if (error instanceof AttachmentUnavailable) return badRequest(error.message);
      throw error;
    }
  }

  if (segments[0] === "spend" && method === "GET") {
    const body: SpendResponse = { providers: await ctx.sessions.spend() };
    return json(body);
  }

  // ── models & credentials ────────────────────────────────────────────────
  if (segments[0] === "models" && method === "GET") {
    const credentials = await ctx.credentials.list();
    const compat = ctx.settings.get().providers.compat;
    const registered = ctx.llm.listProviders();
    // Only what the person can actually reach. `?all=1` returns the whole
    // catalogue, which the settings surfaces use to *offer* a model.
    const all = url.searchParams.get("all") === "1";
    const body: ModelsResponse = {
      models: all
        ? ctx.llm.catalog.list()
        : availableModels(ctx.llm.catalog, { credentials, compat, registered }),
      configured: [...configuredProviders({ credentials, compat, registered })].sort(),
    };
    return json(body);
  }

  if (segments[0] === "credentials" && segments[1] && method === "PUT") {
    const input = await readJson<{ secret: string }>(request);
    if (!input.secret) {
      await ctx.credentials.delete(segments[1]);
      return json({ set: false });
    }
    await ctx.credentials.set(segments[1], input.secret);
    // Never echo the value back (§13.1).
    return json({ set: true });
  }

  // ── commands ────────────────────────────────────────────────────────────
  if (segments[0] === "commands") {
    if (segments.length === 1 && method === "GET") {
      const body: CommandsResponse = {
        commands: ctx.commands.list().map(toWireCommand) as never,
      };
      return json(body);
    }
    if (segments[1] === "complete" && method === "POST") {
      const input = await readJson<CompleteRequest>(request);
      const body: CompleteResponse = {
        completions: await ctx.commands.complete(input.input, input.sessionId),
      };
      return json(body);
    }
  }

  // ── settings ────────────────────────────────────────────────────────────
  if (segments[0] === "settings") {
    if (method === "GET") {
      const body: SettingsResponse = {
        settings: ctx.settings.get(),
        credentials: await ctx.credentials.list(),
        secretBackend: ctx.credentials.backend,
        secretBackendReason: ctx.credentials.backendReason,
      };
      return json(body);
    }
    if (method === "PUT") {
      const input = await readJson<Record<string, unknown>>(request);
      try {
        return json({ settings: await ctx.settings.update(input as never) });
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : String(error));
      }
    }
  }

  // ── mcp ─────────────────────────────────────────────────────────────────
  if (segments[0] === "mcp" && segments[1] === "status" && method === "GET") {
    const body: McpStatusResponse = { servers: ctx.mcp.list() };
    return json(body);
  }

  // ── cron ────────────────────────────────────────────────────────────────
  if (segments[0] === "cron" && segments[1] === "jobs") {
    if (method === "GET") {
      const jobs = await ctx.cron.list();
      const body: CronResponse = {
        jobs: jobs.map((job) => ({
          ...job,
          nextRun: ctx.cron.nextRun(job)?.toISOString(),
          scheduleText: describeSchedule(job.schedule),
        })),
        paused: ctx.cron.isPaused(),
      };
      return json(body);
    }
    if (method === "POST") {
      const input = await readJson<Parameters<typeof ctx.cron.add>[0]>(request);
      try {
        return json(await ctx.cron.add(input), 201);
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : String(error));
      }
    }

    const jobId = segments[2];
    if (jobId && method === "PATCH") {
      const input = await readJson<Record<string, unknown>>(request);
      await ctx.cron.update(jobId, input as never);
      return json({ ok: true });
    }
    if (jobId && method === "DELETE") {
      await ctx.cron.remove(jobId);
      return json({ ok: true });
    }
    if (jobId && segments[3] === "run" && method === "POST") {
      return json({ sessionId: await ctx.cron.runNow(jobId) });
    }
  }

  // ── extensions ──────────────────────────────────────────────────────────
  if (segments[0] === "extensions") {
    if (segments.length === 1 && method === "GET") {
      const body: ExtensionsResponse = { extensions: ctx.extensions.list() };
      return json(body);
    }
    const name = segments[1];
    if (name && segments[2] === "source" && method === "GET") {
      const source = await ctx.extensions.source(name);
      return source === undefined ? notFound("extension") : json({ source });
    }
    if (name && method === "PATCH") {
      const input = await readJson<{ enabled?: boolean; reload?: boolean }>(request);
      if (input.reload) return json(await ctx.extensions.reload(name) ?? {});
      if (input.enabled === true) return json(await ctx.extensions.enable(name) ?? {});
      if (input.enabled === false) return json(await ctx.extensions.disable(name) ?? {});
      return badRequest("nothing to do");
    }
    if (name && method === "DELETE") {
      return json({ ok: await ctx.extensions.remove(name) });
    }
  }

  // ── plugin inspector (§13.3) ────────────────────────────────────────────
  if (segments[0] === "plugins" && method === "GET") {
    return json({ tree: ctx.inspect() });
  }

  return undefined;
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    return await request.json() as T;
  } catch {
    return {} as T;
  }
}
