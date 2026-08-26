/** Typed REST client (PLAN.md §11.2). */

import type {
  AgentResolvedResponse,
  AgentsResponse,
  CommandsResponse,
  CompleteResponse,
  CreateSessionRequest,
  CronResponse,
  ExtensionsResponse,
  McpStatusResponse,
  MetaResponse,
  ModelsResponse,
  PluginsResponse,
  RecordsResponse,
  SessionInfo,
  SessionsResponse,
  Settings,
  SettingsResponse,
  SkillsResponse,
  SpendResponse,
} from "./types.ts";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json() as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // Not JSON; the status line is the best we have.
    }
    throw new ApiError(response.status, message);
  }
  return await response.json() as T;
}

const send = <T>(method: string, path: string, body?: unknown) =>
  request<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

export const api = {
  meta: () => request<MetaResponse>("meta"),

  sessions: () => request<SessionsResponse>("sessions"),
  createSession: (input: CreateSessionRequest = {}) => send<SessionInfo>("POST", "sessions", input),
  deleteSession: (id: string) => send<{ ok: boolean }>("DELETE", `sessions/${id}`),
  renameSession: (id: string, title: string) =>
    send<{ ok: boolean }>("PATCH", `sessions/${id}`, { title }),
  /** Opens the OS folder picker on the machine running the server. */
  chooseFolder: (startIn?: string) =>
    send<{ supported: boolean; path: string | null; reason?: string }>(
      "POST",
      "dialog/folder",
      { startIn },
    ),
  setSessionCwd: (id: string, cwd: string) =>
    send<{ cwd: string }>("PUT", `sessions/${id}/cwd`, { cwd }),
  branchSession: (id: string, tipRecordId: string) =>
    send<{ ok: boolean }>("PATCH", `sessions/${id}`, { tipRecordId }),
  records: (id: string) => request<RecordsResponse>(`sessions/${id}/records`),

  agents: () => request<AgentsResponse>("agents"),
  resolvedAgent: (name: string) => request<AgentResolvedResponse>(`agents/${name}/resolved`),
  saveAgent: (name: string, body: unknown) => send<unknown>("PUT", `agents/${name}`, body),
  deleteAgent: (name: string) => send<{ ok: boolean }>("DELETE", `agents/${name}`),

  skills: () => request<SkillsResponse>("skills"),
  skill: (name: string) => request<{ meta: unknown; body: string }>(`skills/${name}`),
  deleteSkill: (name: string) => send<{ ok: boolean }>("DELETE", `skills/${name}`),

  models: () => request<ModelsResponse>("models"),
  spend: () => request<SpendResponse>("spend"),
  /** The value is never returned; only whether one is set (§13.1). */
  setCredential: (provider: string, secret: string) =>
    send<{ set: boolean }>("PUT", `credentials/${provider}`, { secret }),

  commands: () => request<CommandsResponse>("commands"),
  complete: (input: string, sessionId: string) =>
    send<CompleteResponse>("POST", "commands/complete", { input, sessionId }),

  settings: () => request<SettingsResponse>("settings"),
  saveSettings: (patch: Partial<Settings>) =>
    send<{ settings: Settings }>("PUT", "settings", patch),

  mcp: () => request<McpStatusResponse>("mcp/status"),

  cron: () => request<CronResponse>("cron/jobs"),
  addCron: (job: unknown) => send<unknown>("POST", "cron/jobs", job),
  updateCron: (id: string, patch: unknown) =>
    send<{ ok: boolean }>("PATCH", `cron/jobs/${id}`, patch),
  deleteCron: (id: string) => send<{ ok: boolean }>("DELETE", `cron/jobs/${id}`),
  runCron: (id: string) => send<{ sessionId: string }>("POST", `cron/jobs/${id}/run`),

  extensions: () => request<ExtensionsResponse>("extensions"),
  extensionSource: (name: string) => request<{ source: string }>(`extensions/${name}/source`),
  patchExtension: (name: string, patch: { enabled?: boolean; reload?: boolean }) =>
    send<unknown>("PATCH", `extensions/${name}`, patch),
  deleteExtension: (name: string) => send<{ ok: boolean }>("DELETE", `extensions/${name}`),

  plugins: () => request<PluginsResponse>("plugins"),
};
