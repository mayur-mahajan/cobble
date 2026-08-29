# Architecture

Cobble is a small plugin kernel with everything else built on top of it as a
plugin — the agent loop, sessions, permissions, the UI server, all of it. This
document describes the layers, then catalogues the seams. **The seam catalogue
is the contract future work extends against**: if a change needs a new seam, add
it here first.

## Layers

Each layer may import only from layers below it. `deno task layers` enforces
this; a package reaching sideways or upward fails the build.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ apps/desktop           main.ts · bundles · server (ws/api/http) · ui/     │
│                        the only place that knows about windows, sockets,  │
│                        and React                                          │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/agent          profiles: prompt + model + tool scope + rules      │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/skills         SKILL.md discovery, the `skill` tool, /commands    │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/core           paths · settings · credentials · sessions ·        │
│                        permissions · built-in tools · ask · commands ·    │
│                        compaction · extensions · cron · mcp               │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/loop           the turn: steps, tool dispatch, AgentHandle        │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/ai             provider-agnostic LLM client + model catalogue     │
├──────────────────────────────────────────────────────────────────────────┤
│ @cobble/kernel         Context · Fiber · Effect · EventBus · Registry     │
└──────────────────────────────────────────────────────────────────────────┘
```

Two upward references are deliberate and both are _type-only ports_:
`@cobble/ai` declares the shape of `settings` and `credentials` it needs rather
than importing `@cobble/core`, and `@cobble/loop` does the same. A plugin
declares what it needs by name in `inject`; the kernel resolves it at load time.

## The kernel in one page

**Context** is a Proxy. `ctx.sessions` resolves the service registered under
that name, from the perspective of the fiber that owns the context — so an
extension sees the same `ctx.tools` the app does, but its registrations are
attributed to _its_ fiber.

**Fiber** is one loaded plugin. It has an inertial lifecycle: a fiber whose
dependencies are all present loads; if a dependency withdraws, it unloads and
waits, and reloads when the dependency comes back. Each transition bumps an
epoch, so a slow `apply()` that finishes after its fiber was disposed has its
effects discarded rather than leaked.

**Effect** is a revertible unit of work. `ctx.effect(() => { …; return cleanup })`
attaches the cleanup to the calling fiber; disposal runs cleanups LIFO. Every
registration in Cobble — tools, commands, hooks, permission rules, WS
subscriptions — is an effect, which is why disabling an extension leaves nothing
behind.

**Two event planes.** Durable facts go to the session JSONL as _records_, and
the UI renders from those. Ephemeral signals (stream deltas, progress, status)
go over the event bus and are never persisted. A reload rebuilds the entire
thread from records alone; anything you cannot see after a reload was never a
record, and that is the intended distinction.

**Waterfall hooks** are the middleware plane: each handler receives a payload
and a `next`, and returns a possibly-modified payload. This is how permissions
gate tool calls, how compaction rewrites a request, and how prompt assembly
injects the skills block.

### Kernel API

| Member                | Signature                                                                               | Notes                                                                 |
| --------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `ctx.plugin`          | `<C>(plugin: Plugin<C>, config?: C) => Fiber<C>`                                        | Load a child plugin under this fiber                                  |
| `ctx.effect`          | `(cb: () => EffectResult, label?: string) => Disposer`                                  | Revertible work; `EffectResult` may be a disposer, a promise, or void |
| `ctx.provide`         | `(name: string, value: unknown) => Disposer`                                            | Register a service; withdrawing reloads dependents                    |
| `ctx.get`             | `<K extends keyof Context>(name: K) => Context[K] \| undefined`                         | Read a service without declaring it (reads through to the live store) |
| `ctx.inject`          | `(deps: string[], cb: (ctx) => void \| Disposer) => Disposer`                           | Run `cb` whenever every dep is present                                |
| `ctx.on` / `ctx.once` | `<K extends keyof Events>(name: K, listener: Events[K], prepend?: boolean) => Disposer` | Listener registration is an effect                                    |
| `ctx.emit`            | `<K>(name: K, ...args: Parameters<Events[K]>) => void`                                  | Fire and forget                                                       |
| `ctx.bail`            | `<K>(name: K, ...args) => ReturnType \| undefined`                                      | First non-undefined return wins                                       |
| `ctx.waterfall`       | `<P>(name: string, initial: P) => Promise<P>`                                           | Middleware chain over a payload                                       |
| `ctx.settle`          | `() => Promise<void>`                                                                   | Resolve once every pending effect has run                             |
| `ctx.stop`            | `() => Promise<void>`                                                                   | Dispose this fiber and its children                                   |
| `ctx.inspect`         | `() => FiberSnapshot`                                                                   | What the plugin inspector renders                                     |

`definePlugin({ name, inject, apply })` is the authoring helper; `inject` is the
list of service names that must exist before `apply` runs.

## Request path

```
composer ──ws──▶ AgentHandle.send
                   │
                   ├─ waterfall  loop/pre-step   ← prompt assembly, compaction,
                   │                                skills block, AGENTS.md
                   ├─ LlmClient.stream ─▶ provider ─▶ SSE ─▶ MessageAccumulator
                   │        │
                   │        └─ delta events ──ws (coalesced per 16ms frame)──▶ UI
                   │
                   ├─ per tool call:
                   │     waterfall  tool/before  ← permissions, skill allowlist
                   │     ToolDef.execute
                   │     waterfall  tool/after   ← truncation, diff attachment
                   │
                   └─ every durable fact ─▶ sessions.append ─▶ JSONL ─▶ record frame
```

`project()` is the only path from records to `ChatMessage[]`. Nothing else may
construct the message array a provider sees — that is what keeps the JSONL an
honest account of what the model was told.

---

# Seam catalogue

## Services

Every service is reached as `ctx.<name>` and declared by exactly one plugin.
"Provided by" names the plugin; `inject` lists what it needs first.

### `ctx.paths` — `@cobble/core`

No dependencies; first in every bundle.

```ts
interface Paths {
  readonly home: string; // $COBBLE_HOME, default ~/.cobble
  readonly sessions: string;
  readonly skills: string;
  readonly extensions: string;
  readonly agents: string;
  readonly logs: string;
  readonly kv: string;
  readonly settingsFile: string;
  readonly credentialsFile: string;
  readonly mcpFile: string;
  readonly agentsMdFile: string;
  readonly workspace: string; // default cwd for new sessions
  ensure(): Promise<void>;
}
```

### `ctx.settings` — `@cobble/core` (injects `paths`)

```ts
interface SettingsService {
  get(): Settings;
  update(patch: DeepPartial<Settings>): Promise<Settings>;
  replace(next: Settings): Promise<Settings>;
  readonly path: string;
}
```

Writes are atomic (temp file + rename) and the file is watched, so an edit made
in an editor reaches the running app.

### `ctx.credentials` — `@cobble/core` (injects `paths`)

```ts
interface CredentialsService {
  get(id: string): Promise<string | undefined>;
  set(id: string, secret: string): Promise<void>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>; // ids only, never secrets
  readonly path: string;
}
```

`credentials.json` is written `0600`. `get` falls back to the conventional
environment variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) when no stored
secret exists, so a terminal-configured machine works with no setup.

### `ctx.llm` — `@cobble/ai` (injects `settings`, `credentials`)

```ts
class LlmClient {
  readonly catalog: Catalog; // models, context windows, pricing
  registerProvider(provider: Provider, env?: ProviderEnv): Disposer;
  hasProvider(id: string): boolean;
  listProviders(): string[];
  stream(req: ChatRequest): AsyncGenerator<StreamEvent>;
  complete(req: ChatRequest): Promise<ChatResponse>; // stream, accumulated
}
```

A provider implements one method — `stream(request, env) → AsyncIterable<StreamEvent>` —
plus its own request/response mapping. Four ship: Anthropic Messages, OpenAI
Responses, Google Gemini, and OpenAI-compatible Chat Completions.

### `ctx.tools` — `@cobble/loop`

```ts
interface ToolRegistry {
  register(tool: AnyToolDef): Disposer;
  get(name: string): AnyToolDef | undefined;
  list(filter?: { names?: string[] }): AnyToolDef[];
}
```

Register through `registerTool(ctx, tool)` / `registerTools(ctx, tools)` so the
registration is attributed to _your_ fiber and disappears with it.

```ts
interface ToolDef<P> {
  name: string; // ^[a-z][a-z0-9_]*$
  description: string; // model-facing
  label?: string; // human-facing ("Read file")
  parameters: z.ZodType<P>;
  inputSchema?: JsonSchema; // overrides derivation (MCP passthrough)
  readOnly?: boolean; // read-only tools are auto-allowed in every mode
  concurrency?: "parallel" | "sequential";
  summarize?(args: P): string; // the collapsed card's one-liner
  /** Canonical permission subject — resolved absolutely against the session cwd. */
  specifier?(args: P, cwd: string): string | undefined;
  execute(args: P, tctx: ToolContext): Promise<ToolResult>;
}

interface ToolContext {
  toolCallId: string;
  turnId: string;
  sessionId?: string;
  cwd: string;
  signal: AbortSignal;
  onProgress(update: ToolProgress): void;
  ask(req: AskRequest): Promise<AskAnswer>;
  ctx: Context;
}
```

`defineTool(def)` validates the definition eagerly, so a bad name or a missing
description fails at load rather than mid-turn. Which tools count as edits (for
`acceptEdits` mode and diff cards) is decided by the permissions plugin's
`EDIT_TOOLS` set, not by a flag on the definition.

### `ctx.loop` — `@cobble/loop`

```ts
interface LoopService {
  runTurn(ctx: Context, opts: LoopOptions): TurnStream;
  createAgent(ctx: Context, base: AgentBase, options?: AgentHandleOptions): AgentHandle;
}
```

`AgentHandle` is the stateful per-session object: `prompt` (async generator),
`send` (background run into an `onEvent` sink), `steer` (inject mid-turn),
`followUp` (queue for after the current turn), `abort`.

### `ctx.sessions` — `@cobble/core` (injects `paths`; also provides `ctx.kv`)

```ts
interface SessionStore {
  create(meta: CreateSessionOptions): Promise<SessionInfo>;
  append(sessionId: string, rec: RecordInput): Promise<SessionRecord>;
  read(sessionId: string): Promise<SessionRecord[]>;
  list(opts?: { limit?: number }): Promise<SessionInfo[]>;
  info(sessionId: string): Promise<SessionInfo | undefined>;
  delete(sessionId: string): Promise<void>;
  setTip(sessionId: string, recordId: string): Promise<void>; // branch / rewind
  getTip(sessionId: string): Promise<string | undefined>;
  rename(sessionId: string, title: string): Promise<void>;
  project(sessionId: string): Promise<Projection>; // records → messages
  reindex(): Promise<number>; // rebuild KV from JSONL
  close(): Promise<void>;
}
```

JSONL is the source of truth; KV holds only the derived index and tip. Deleting
`kv.db` costs nothing — `/session reindex` rebuilds it. A torn last line (a
crash mid-write) is tolerated and truncated with a warning.

### `ctx.permissions` — `@cobble/core` (injects `settings`, `sessions`)

```ts
interface PermissionService {
  check(
    toolName: string,
    specifier: string | undefined,
    meta: { readOnly: boolean; isEdit?: boolean; withinCwd?: boolean },
  ): PermissionAction; // "allow" | "deny" | "ask"
  request(req: PermissionRequest): Promise<PermissionDecision>;
  answer(permId: string, decision: PermissionDecision): boolean;
  pending(): PendingPermission[];
  addRule(rule: PermissionRule, scope: "session" | "persistent"): Disposer;
  rules(): PermissionRule[];
  mode(): PermissionMode; // ask | acceptEdits | readOnly
  setModeOverride(mode: PermissionMode | undefined): void;
  setAutoAnswer(fn: ((req: PendingPermission) => PermissionDecision | undefined) | undefined): void;
}
```

A rule is `{ tool, specifier?, action }`, where `specifier` is a glob over the
tool's canonical specifier. Among matching rules, precedence is by action —
`deny` beats `allow` beats `ask` — not by specificity; with no match the mode
decides (`readOnly` denies, `acceptEdits` allows edits inside the cwd, otherwise
ask), and read-only tools are allowed in every mode. **Allow always** generalises
the concrete specifier to a rule (`git push` → `git *`, a path → its directory)
and shows you the rule it wrote.

### `ctx.ask` — `@cobble/core`

```ts
interface AskService {
  ask(sessionId: string, request: AskRequest): Promise<AskAnswer>;
  answer(askId: string, answer: AskAnswer): boolean;
  pending(): PendingAsk[];
  setAutoAnswer(fn: ((req: PendingAsk) => AskAnswer | undefined) | undefined): void;
  cancelAll(): void;
}
```

Backs the `ask_user` tool. Headless and cron runs install an auto-answerer so a
question resolves without a human instead of hanging.

### `ctx.commands` — `@cobble/core`

```ts
interface CommandService {
  register(spec: CommandSpec): Disposer;
  list(): CommandSpec[];
  get(name: string): CommandSpec | undefined;
  parse(input: string): ParsedCommand | null;
  execute(input: string, sessionId: string): Promise<CommandOutcome>;
  complete(input: string, sessionId: string): Promise<string[]>;
}
```

`CommandSpec` carries `name`, `description`, `argumentHint`, `args` (each with
an optional `complete()`), `booleanFlags`, `subcommands`, and `run`. Register
through `registerCommand(ctx, spec)` / `registerCommands(ctx, specs)`: they
stamp `ownerCtx` onto the spec and every subcommand, so the command runs against
_your_ context and can reach the services your plugin declared. The registry's
own context cannot see them.

### `ctx.compaction` — `@cobble/core` (injects `settings`, `sessions`, `llm`, `commands`)

```ts
class Compactor {
  compact(
    sessionId: string,
    opts?: { instructions?: string; trigger?: "auto" | "manual" },
  ): Promise<CompactResult>;
  shouldCompact(messages: ChatMessage[], model: ModelRef | undefined): boolean;
}
```

Summarises to a `summary` record; projection emits it at the boundary seam so
the model reads it in the right order.

### `ctx.extensions` — `@cobble/core` (injects `paths`, `tools`, `commands`, `permissions`)

```ts
interface ExtensionService {
  list(): ExtensionInfo[];
  get(name: string): ExtensionInfo | undefined;
  scan(): Promise<ExtensionInfo[]>;
  reload(name: string): Promise<ExtensionInfo | undefined>;
  enable(name: string): Promise<ExtensionInfo | undefined>;
  disable(name: string): Promise<ExtensionInfo | undefined>;
  remove(name: string): Promise<boolean>;
  create(input: { name: string; description?: string; code: string }): Promise<ExtensionInfo>;
  source(name: string): Promise<string | undefined>;
  readonly dir: string;
}
```

### `ctx.cron` — `@cobble/core` (injects `kv`, `sessions`, `tools`, `commands`, `permissions`, `llm`, `paths`, `settings`)

```ts
interface CronService {
  add(job: NewCronJob): Promise<CronJob>;
  update(id: string, patch: Partial<CronJob>): Promise<void>;
  remove(id: string): Promise<void>;
  list(): Promise<CronJob[]>;
  get(id: string): Promise<CronJob | undefined>;
  runNow(id: string): Promise<string>; // returns the session id it ran in
  nextRun(job: CronJob): Date | undefined;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}
```

Cron expressions are evaluated in **local** time. Unattended runs force
`readOnly` permission mode unless the job opts out.

### `ctx.mcp` — `@cobble/core` (injects `paths`, `tools`, `commands`, `credentials`)

```ts
interface McpService {
  list(): McpServerInfo[];
  get(name: string): McpServerInfo | undefined;
  reload(): Promise<void>;
  add(name: string, config: ServerConfig): Promise<void>;
  remove(name: string): Promise<void>;
  setEnabled(name: string, enabled: boolean): Promise<void>;
  toolsFor(name: string): string[];
}
```

stdio and streamable-HTTP transports; server tools are bridged into `ctx.tools`
under `mcp__<server>__<tool>` and server prompts into slash commands.

### `ctx.skills` — `@cobble/skills` (injects `paths`, `tools`, `commands`, `permissions`)

```ts
interface SkillService {
  list(): SkillMeta[];
  get(name: string): SkillMeta | undefined;
  readBody(name: string): string | undefined;
  problems(): SkillProblem[]; // invalid SKILL.md files, reported not thrown
  scan(): Promise<SkillMeta[]>;
  create(
    input: { name; description; instructions; argumentHint?; allowedTools?; files? },
  ): Promise<SkillMeta>;
  update(name: string, patch: { description?: string; instructions?: string }): Promise<SkillMeta>;
  remove(name: string): Promise<boolean>;
  readonly userDir: string;
}
```

### `ctx.agents` — `@cobble/agent` (injects `paths`, `settings`, `sessions`, `tools`, `commands`, `permissions`, `skills`, `llm`)

```ts
interface AgentService {
  list(): ProfileInfo[];
  get(name: string): ProfileInfo | undefined;
  invalid(): InvalidProfile[];
  scan(): Promise<ProfileInfo[]>;
  create(profile: Profile, promptBody: string): Promise<ProfileInfo>;
  update(name: string, patch: Partial<Profile> & { promptBody?: string }): Promise<ProfileInfo>;
  remove(name: string): Promise<boolean>;
  readonly dir: string;

  resolve(name: string): ResolvedProfile | undefined; // against what is registered now
  bind(sessionId: string, profileName: string): Disposer;
}
```

`BASE_TOOLS` (`read`, `write`, `edit`, `ls`, `glob`, `grep`, `ask_user`,
`skill`) is present in every profile and cannot be removed. A profile _adds_
tools and _restricts_ with permission rules — never by taking a base tool away.

## Waterfall hooks

Middleware. Return the payload (possibly modified), or call `next(payload)` and
return its result. Returning nothing leaves the payload untouched.

### `loop/pre-step`

```ts
"loop/pre-step"(
  payload: {
    request: ChatRequest;
    turnId: string;
    stepIndex: number;
    sessionId?: string;
    /** The loop-scoped context, so a hook can reach services it injected. */
    ctx: Context;
  },
  next: (payload?: PreStepPayload) => Promise<PreStepPayload>,
): PreStepPayload | Promise<PreStepPayload> | void;
```

Runs once per step, before the request goes to the provider. Prompt assembly,
the `<available-skills>` block, `AGENTS.md`, and auto-compaction all live here.

### `tool/before`

```ts
"tool/before"(
  payload: {
    call: { toolCallId: string; toolName: string; args: unknown };
    tool: AnyToolDef | undefined;
    /** Plain-language reason; becomes an isError result and the tool never runs. */
    deny?: string;
    turnId: string;
    sessionId?: string;
    /** The session's working directory — what `acceptEdits` is scoped to. */
    cwd: string;
    ctx: Context;
  },
  next: (payload?: ToolBeforePayload) => Promise<ToolBeforePayload>,
): ToolBeforePayload | Promise<ToolBeforePayload> | void;
```

The permission seam. Setting `payload.deny` short-circuits execution — the
reason becomes an `isError` tool result the model can read and respond to,
rather than a crash. A hook may also rewrite `call.args`.

### `tool/after`

```ts
"tool/after"(
  payload: {
    call: { toolCallId: string; toolName: string; args: unknown };
    tool: AnyToolDef | undefined;
    result: ToolResult;
    durationMs: number;
    turnId: string;
    sessionId?: string;
    cwd: string;
    ctx: Context;
  },
  next: (payload?: ToolAfterPayload) => Promise<ToolAfterPayload>,
): ToolAfterPayload | Promise<ToolAfterPayload> | void;
```

Runs before the result reaches the model. Output truncation and diff attachment
live here.

### `compaction/prompt`

```ts
"compaction/prompt"(
  payload: { prompt: string; sessionId: string },
  next: (payload?: { prompt: string; sessionId: string }) => Promise<…>,
): … | void;
```

Customise the summarisation prompt.

## Events

Notifications. Emitted with `ctx.emit`, observed with `ctx.on`. None of these
are in a request's critical path — a slow listener cannot stall a turn.

| Event                   | Signature                                                            |
| ----------------------- | -------------------------------------------------------------------- |
| `settings/changed`      | `(next: Settings, prev: Settings) => void`                           |
| `credentials/changed`   | `(id: string, present: boolean) => void`                             |
| `llm/providers-changed` | `(providerIds: string[]) => void`                                    |
| `session/created`       | `(sessionId: string) => void`                                        |
| `session/record`        | `(sessionId: string, record: SessionRecord) => void`                 |
| `session/deleted`       | `(sessionId: string) => void`                                        |
| `loop/turn-start`       | `(turnId: string, sessionId?: string) => void`                       |
| `loop/turn-end`         | `(turnId: string, reason: string, sessionId?: string) => void`       |
| `tool/registered`       | `(name: string) => void`                                             |
| `permission/pending`    | `(request: PendingPermission) => void`                               |
| `permission/resolved`   | `(permId: string, decision: PermissionDecision) => void`             |
| `ask/pending`           | `(askId: string, request: AskRequest, sessionId: string) => void`    |
| `ask/answered`          | `(askId: string, answer: AskAnswer, sessionId: string) => void`      |
| `command/registered`    | `(name: string) => void`                                             |
| `command/executed`      | `(name: string, outcome: CommandOutcome) => void`                    |
| `compaction/done`       | `(sessionId: string, trigger: "auto" \| "manual") => void`           |
| `skills/changed`        | `(names: string[]) => void`                                          |
| `agents/changed`        | `(names: string[]) => void`                                          |
| `extension/loaded`      | `(name: string) => void`                                             |
| `extension/unloaded`    | `(name: string) => void`                                             |
| `extension/error`       | `(name: string, error: string) => void`                              |
| `mcp/status`            | `(name: string, status: ServerStatus) => void`                       |
| `mcp/changed`           | `() => void`                                                         |
| `cron/completed`        | `(job: CronJob, sessionId: string, status: "ok" \| "error") => void` |
| `cron/changed`          | `() => void`                                                         |

Kernel-internal events (`internal/plugin`, `internal/status`,
`internal/service`, `internal/error`) drive the plugin inspector. Observe them;
do not build behaviour on them.

## Wire protocol

The desktop shell and the browser both speak the same WebSocket protocol against
`--server` mode, so the UI has no privileged path.

**Client → server:** `subscribe`, `unsubscribe`, `prompt`, `steer`, `abort`,
`command`, `ask-answer`, `permission-answer`, `ping`.

**Server → client:** `record` (durable — the thread renders from these),
`delta` (ephemeral, coalesced per 16 ms frame), `block-start` / `block-end`,
`turn-state`, `tool-progress`, `ask`, `permission`, `cost`, `command-outcome`,
`invalidate`, `notify`, `error`, `pong`.

The split matters: a client that missed every `delta` frame still renders the
correct thread from `record` frames alone.

## Platform seams

Everything Cobble does differently per OS ends in an exec — `osascript`,
`zenity`, `powershell`, `security`, `secret-tool` — and that exec is the part a
Linux CI runner can never execute. So the OS-specific knowledge is isolated in
`packages/core/src/platform/`, behind interfaces, and the shared code calls it
through them.

Four seams live here today: the folder picker, the keychain, opening a URL, and
running or killing a process. `src/credentials.ts` (no POSIX modes on Windows)
is the one place that still branches inline, and it is a single `chmod` rather
than a code path worth a seam.

```
packages/core/src/platform/
  exec.ts                the Exec seam: what a platform module gets instead of Deno.Command
  open-url.ts            openUrl(url, os, exec) — one implementation for three callers
  folder/picker.ts       FolderPicker + DialogUnavailable — the contract
  folder/{macos,linux,windows}.ts
  folder/mod.ts          pickerFor(os)
  keychain/backend.ts    SecretBackend + KeychainDeps — the contract
  keychain/{macos,linux,windows}.ts
  keychain/mod.ts        keychainFor(os, deps)
  process/ops.ts         ProcessOps + ProcessDeps — the contract
  process/{posix,windows}.ts
  process/mod.ts         processFor(os)
```

### `Exec` — the one way out to a program

```ts
type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;
```

`spawn` is the real implementation. Output is returned **raw**: trimming belongs
to whoever parses it, because the difference between `\n` and `\r\n` is itself
platform behaviour worth asserting.

### `FolderPicker` — `src/dialog.ts` calls it

```ts
interface FolderPicker {
  readonly os: typeof Deno.build.os;
  command(request: FolderRequest, exec: Exec): Promise<FolderCommand>;
  parse(result: ExecResult): string | undefined; // undefined = the person cancelled
}
```

Three steps, and only the middle one needs a machine: build the command, run it,
read the result. `chooseFolder` owns the middle and the error mapping; each
platform owns the two ends. `command` takes `exec` because Linux has to look
before it leaps — it has two possible pickers and neither is guaranteed present.

### `SecretBackend` — `src/keychain.ts` calls it

```ts
interface KeychainDeps {
  index: Index;
  store: FileStore;
  exec: Exec;
}
function keychainFor(os, deps): SecretBackend | undefined;
```

All three vaults take the same dependency even though only Windows uses
`store`, so the registry is a lookup rather than a switch. `chooseBackend` is
shared: it round-trips a canary through whichever backend the registry returns
and falls back to the file when the platform tool is missing or refuses.

### `ProcessOps` — `src/tools/shell.ts` calls it

```ts
interface ProcessOps {
  readonly os: "posix" | "windows";
  shell(command: string, env: EnvLookup): { cmd: string; args: string[] };
  spawnOptions(): Record<string, unknown>;
  killTree(child: KillableChild, deps: ProcessDeps): Promise<void>;
}
```

Spawning and killing are one contract because they are coupled: POSIX can signal
a whole tree only because the child was spawned into its own process group, so
`spawnOptions` and `killTree` have to agree. `killTree` is asynchronous on every
platform even though only Windows has anything to wait for — it shells out to
`taskkill`, and a caller that does not await it leaves a process running after
the tool call has returned. Unlike the other two registries `processFor` always
answers: every non-Windows platform Deno runs on is POSIX enough.

### Why the seams take `os` and `exec`

Both are parameters with real defaults, not configuration. Passing them is how a
test drives another platform's code path without that platform:
`chooseFolder(options, "windows", fakeExec)` runs the PowerShell branch on
Linux and asserts the script it built. That is the difference between a bug
found by `deno task test` and a bug found by a Windows user.

## Observability

Every I/O-performing service method opens a span named `cobble.<service>.<op>`.
Nothing leaves the machine unless `OTEL_DENO=1` and an endpoint are set _and_
`settings.telemetry.enabled` is true.

## Extending this document

Adding a service, event, or hook means adding a row here in the same change.
A seam that is not catalogued is not a seam — it is an accident someone will
depend on.
