# Cobble — Implementation Plan

An extensible agent harness built as a Deno desktop application. This document is the complete build
specification: a coding agent should be able to execute it milestone by milestone without further
design decisions. Where a choice had to be made, it is made here and marked **Decision**.

---

## 1. Product summary

Cobble is a desktop chat application (macOS, Windows, Linux) hosting a plugin-based agent harness.
Users converse with an agent that can read/write files, run commands, use MCP servers, run skills,
schedule autonomous tasks, and — critically — **extend itself**: the agent can author new tools,
skills, and extensions into its own inventory at runtime. Users switch between agent identities
(coding, research, office, home, custom) that scope which tools/skills/servers are available.
Non-technical users are first-class: the agent can ask them structured questions through a form UI,
and permission prompts are plain-language.

Everything above a ~500-line plugin kernel is a plugin wired through services (seams). Nothing in
the core is privileged; the agent loop, the tool registry, the session log, the UI bridge — all are
replaceable plugins.

### 1.1 Architecture layers (bottom to top)

```
┌─────────────────────────────────────────────────────┐
│ app      desktop shell, React UI, WS bridge          │
├─────────────────────────────────────────────────────┤
│ agent    agent identities/profiles, scoping          │
├─────────────────────────────────────────────────────┤
│ skills   SKILL.md loading, invocation, authoring     │
├──────────────────────────┬──────────────────────────┤
│ loop                     │ core                     │
│ agent loop, turns/steps, │ tools (fs/shell), JSONL  │
│ tool execution           │ sessions, compaction,    │
│                          │ permissions, extensions, │
│                          │ cron, MCP, ask-user      │
├──────────────────────────┴──────────────────────────┤
│ ai       unified LLM API, providers, cost, OTel      │
├─────────────────────────────────────────────────────┤
│ kernel   Context, plugins, services, effects, events │
└─────────────────────────────────────────────────────┘
```

`loop` and `core` are siblings (both sit on `ai`+`kernel`); `skills` depends on both; `agent`
composes everything into named profiles; `app` is the desktop delivery vehicle.

### 1.2 Design principles (enforced throughout)

1. **Everything is a plugin.** Each capability = a plugin that `provide`s services and/or `inject`s
   others. Adding a feature never edits the kernel; removing a plugin fully reverts its effects.
2. **Seams over implementations.** Layers depend on service _interfaces_ (`ctx.llm`, `ctx.tools`,
   `ctx.sessions`, `ctx.permissions`, `ctx.commands`, …), never on concrete classes from another
   package.
3. **Model-visible means logged.** Anything that reaches the model must be reconstructible from the
   append-only session JSONL. UI rendering, resume, forking, compaction, cost display are all
   _projections_ of that log.
4. **Revertible effects.** Every registration (tool, listener, command, cron job, MCP connection)
   goes through `ctx.effect()` and unwinds automatically when its plugin unloads. This is what makes
   runtime self-extension safe.
5. **Two event planes.** Durable session events (JSONL) vs. ephemeral runtime events (kernel event
   bus). Never confuse them.
6. **Non-technical-user safe.** Plain-language permission prompts, structured question forms, no raw
   JSON shown by default, succinct captions that never address the user ("Saved", not "Your file has
   been saved!").

### 1.3 Locked decisions

| Area                 | Decision                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime              | Deno ≥ 2.9 (pin exact version in `.dvmrc`-style `deno.json` comment + CI), TypeScript strict                                                                                                                        |
| Desktop shell        | `deno desktop` (official, Deno 2.9+), default **webview** backend; CEF backend as opt-in build flag                                                                                                                 |
| Fallback shell       | Same code runs as `deno task dev:server` (localhost + browser) — keep working at all times as insurance and for e2e tests                                                                                           |
| UI                   | React 19 + TypeScript, bundled with `deno bundle` (esbuild-based), no Node/npm toolchain                                                                                                                            |
| UI state             | zustand (npm:zustand) + React context for theme                                                                                                                                                                     |
| Markdown             | npm:react-markdown + remark-gfm + rehype-highlight                                                                                                                                                                  |
| Schema/validation    | zod v4 (`npm:zod@^4`) everywhere — Standard Schema compliant (kernel accepts any Standard Schema), `z.toJSONSchema()` for tool wire format                                                                          |
| Providers v1         | Anthropic, OpenAI, Google Gemini, OpenAI-compatible (configurable baseURL: Ollama, LM Studio, Groq, DeepSeek, OpenRouter…)                                                                                          |
| Platforms            | macOS, Windows, Linux from day one; CI builds all three every release                                                                                                                                               |
| Design language      | "Cool precise" (Linear-like): neutral grays, 1px borders, tight spacing, keyboard-first, Inter + JetBrains Mono, light + dark                                                                                       |
| Persistence          | Sessions: JSONL files (source of truth). Indexes/cron/state: Deno KV (`--unstable-kv`). Settings: JSON files                                                                                                        |
| Secrets              | `~/.cobble/credentials.json` chmod 600 (OS keychain integration is a later milestone, seam provided now)                                                                                                            |
| App/data dir         | `~/.cobble/` (override with `COBBLE_HOME` env var)                                                                                                                                                                  |
| UI↔backend transport | One WebSocket (`/ws`) with typed JSON messages + REST for CRUD reads                                                                                                                                                |
| Telemetry            | Deno built-in OTel (`OTEL_DENO=1`); libraries instrument via `npm:@opentelemetry/api@^1` only                                                                                                                       |
| Cron engine          | npm:croner for schedule parsing + in-process timers, jobs persisted in Deno KV. (Do **not** use `Deno.cron`: it cannot manage dynamically added/removed jobs cleanly.)                                              |
| MCP                  | npm:@modelcontextprotocol/sdk client; stdio + streamable-HTTP transports                                                                                                                                            |
| Package names        | JSR-style scoped: `@cobble/kernel`, `@cobble/ai`, `@cobble/loop`, `@cobble/core`, `@cobble/skills`, `@cobble/agent`, app in `apps/desktop`                                                                          |
| Agent profiles       | YAML (`agent.yml`) + sibling `prompt.md`; editable both via settings UI and files                                                                                                                                   |
| Project instructions | `AGENTS.md` discovery chain (global + cwd ancestors), re-read every step                                                                                                                                            |
| Base capabilities    | File ops, session/JSONL persistence, ask_user, skill invocation, MCP infrastructure are **locked into every profile** — profiles add on top, never remove; safety is governed by permission rules, not tool removal |

### 1.4 Glossary

- **Context (`ctx`)** — the one object every plugin receives; carries services, events, effects.
- **Plugin** — `(ctx, config) => void` function, `{ apply }` object, or class; unit of composition.
- **Fiber** — one runtime instantiation of a plugin: lifecycle state + disposables list.
- **Service** — a named value on the context (`ctx.llm`), provided by one plugin, injected by
  others.
- **Effect** — a tracked side effect with an inverse (disposer), LIFO-unwound on plugin unload.
- **Turn** — one user prompt → everything until the agent owes no more work.
- **Step** — one model request + its tool executions. A turn contains ≥1 steps.
- **Session** — one conversation; one JSONL file; records form a tree via `parentId`.
- **Profile** — an agent identity (model + system prompt + allowed tools/skills/MCP + permission
  policy).
- **Skill** — a SKILL.md package (instructions + optional files) invocable by user (`/name`) or
  model.
- **Extension** — agent- or user-authored plugin loaded from `~/.cobble/extensions/`.

---

## 2. Repository layout

```
cobble/
├── deno.json                 # workspace root: members, imports, tasks, fmt, lint, compilerOptions
├── PLAN.md                   # this file
├── README.md
├── .github/workflows/ci.yml  # lint + check + test on 3 OSes
├── .github/workflows/release.yml
├── packages/
│   ├── kernel/
│   │   ├── deno.json         # { "name": "@cobble/kernel", "exports": "./mod.ts" }
│   │   ├── mod.ts
│   │   ├── src/context.ts
│   │   ├── src/fiber.ts
│   │   ├── src/registry.ts
│   │   ├── src/events.ts
│   │   ├── src/effect.ts
│   │   ├── src/types.ts
│   │   └── test/*.test.ts
│   ├── ai/
│   │   ├── deno.json
│   │   ├── mod.ts
│   │   ├── src/types.ts      # messages, parts, stream events, usage, errors
│   │   ├── src/client.ts     # LlmClient: registry of providers, retry, otel
│   │   ├── src/catalog.ts    # model catalog + pricing + cost math
│   │   ├── src/catalog-data.ts
│   │   ├── src/sse.ts        # SSE parsing over web streams
│   │   ├── src/otel.ts
│   │   ├── src/plugin.ts     # kernel plugin: provides ctx.llm
│   │   ├── providers/anthropic/mod.ts
│   │   ├── providers/openai/mod.ts
│   │   ├── providers/google/mod.ts
│   │   ├── providers/openai-compat/mod.ts
│   │   └── test/…            # fixture-driven; test/fixtures/*.sse
│   ├── loop/
│   │   ├── deno.json
│   │   ├── mod.ts
│   │   ├── src/tool.ts       # ToolDef, ToolContext, ToolResult, defineTool()
│   │   ├── src/loop.ts       # runStep/runTurn state machine
│   │   ├── src/agent.ts      # AgentHandle class (steer/followUp/abort)
│   │   ├── src/events.ts     # loop event + hook types
│   │   ├── src/plugin.ts     # provides ctx.loop, ctx.tools
│   │   └── test/…
│   ├── core/
│   │   ├── deno.json
│   │   ├── mod.ts
│   │   ├── src/paths.ts      # ctx.paths service (COBBLE_HOME resolution)
│   │   ├── src/settings.ts   # ctx.settings
│   │   ├── src/credentials.ts
│   │   ├── src/sessions/{store.ts,records.ts,projection.ts,plugin.ts}
│   │   ├── src/permissions/{rules.ts,service.ts,plugin.ts}
│   │   ├── src/tools/{read.ts,write.ts,edit.ts,ls.ts,glob.ts,grep.ts,shell.ts,fetch.ts,ask-user.ts,mod.ts}
│   │   ├── src/compaction/{compactor.ts,plugin.ts}
│   │   ├── src/commands/{service.ts,parser.ts,plugin.ts}   # slash command registry
│   │   ├── src/extensions/{loader.ts,manifest.ts,authoring-tools.ts,plugin.ts}
│   │   ├── src/cron/{scheduler.ts,tools.ts,plugin.ts}
│   │   ├── src/mcp/{client.ts,config.ts,tools-bridge.ts,plugin.ts}
│   │   └── test/…
│   ├── skills/
│   │   ├── deno.json
│   │   ├── mod.ts
│   │   ├── src/{format.ts,loader.ts,invoke.ts,authoring.ts,commands.ts,plugin.ts}
│   │   └── test/…
│   └── agent/
│       ├── deno.json
│       ├── mod.ts
│       ├── src/{profile.ts,loader.ts,scope.ts,agents-md.ts,commands.ts,plugin.ts}
│       ├── builtin/{general,coding,research,office,home}/{agent.yml,prompt.md}
│       └── test/…
├── apps/
│   └── desktop/
│       ├── deno.json
│       ├── main.ts           # entrypoint: kernel boot + Deno.serve + Deno.BrowserWindow
│       ├── src/server/{http.ts,ws.ts,api.ts,protocol.ts}
│       ├── src/bundles.ts    # base plugin composition ("bundle" lists)
│       ├── ui/               # React app
│       │   ├── index.html
│       │   ├── main.tsx
│       │   ├── app.tsx
│       │   ├── theme/{tokens.css,theme.tsx}
│       │   ├── lib/{ws.ts,api.ts,store.ts,types.ts}   # types.ts imports protocol types
│       │   ├── components/…  # per §12
│       │   └── assets/fonts/{Inter*,JetBrainsMono*}.woff2
│       ├── static/           # deno bundle output (gitignored)
│       └── icons/{icon.icns,icon.ico,icon.png}
└── docs/
    ├── architecture.md
    ├── extension-api.md
    ├── skill-format.md
    └── profile-format.md
```

Root `deno.json` (write exactly, adjusting versions to latest at implementation time):

```jsonc
{
  "workspace": [
    "./packages/kernel",
    "./packages/ai",
    "./packages/loop",
    "./packages/core",
    "./packages/skills",
    "./packages/agent",
    "./apps/desktop"
  ],
  "imports": {
    "zod": "npm:zod@^4",
    "@opentelemetry/api": "npm:@opentelemetry/api@^1.9",
    "@std/assert": "jsr:@std/assert@^1",
    "@std/path": "jsr:@std/path@^1",
    "@std/fs": "jsr:@std/fs@^1",
    "@std/testing": "jsr:@std/testing@^1",
    "@std/async": "jsr:@std/async@^1",
    "@std/jsonc": "jsr:@std/jsonc@^1",
    "@std/front-matter": "jsr:@std/front-matter@^1",
    "@std/yaml": "jsr:@std/yaml@^1",
    "@std/ulid": "jsr:@std/ulid@^1",
    "croner": "npm:croner@^9",
    "@modelcontextprotocol/sdk": "npm:@modelcontextprotocol/sdk@^1"
  },
  "unstable": ["kv"],
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "jsx": "react-jsx",
    "jsxImportSource": "react",
    "lib": ["deno.window", "dom", "dom.iterable"]
  },
  "fmt": { "lineWidth": 100 },
  "lint": { "rules": { "tags": ["recommended"] } },
  "tasks": {
    "test": "deno test -A",
    "check": "deno check .",
    "dev": "deno desktop --hmr apps/desktop/main.ts",
    "dev:server": "deno run -A apps/desktop/main.ts --server",
    "bundle:ui": "deno bundle --platform browser --minify apps/desktop/ui/main.tsx -o apps/desktop/static/app.js",
    "build": "deno task bundle:ui && deno desktop apps/desktop/main.ts -o dist/Cobble"
  }
}
```

UI-only npm deps (react, react-dom, zustand, react-markdown, remark-gfm, rehype-highlight) go in
`apps/desktop/deno.json` `imports`, not the root, so backend packages never resolve them.

Conventions (all milestones):

- Every `packages/*` exports only from `mod.ts`; internal files are not imported across packages.
- No package imports a package above it in the layer diagram. Enforce with a lint check script
  (`scripts/check-layers.ts`, run in CI): parse imports, assert allowed edges `ai→kernel`,
  `loop→{kernel,ai}`, `core→{kernel,ai,loop}` (core may import loop's ToolDef types),
  `skills→{kernel,loop,core}`, `agent→{kernel,loop,core,skills}`, `desktop→everything`.
- Every service interface lives in the package that _consumes least_, i.e., seams are declared where
  they're provided, and augmented onto `Context` via declaration merging.
- All IDs are ULIDs (`@std/ulid`) unless noted.
- Errors: each package defines a base error class (`KernelError`, `AiError`, …) with `code: string`
  and `cause`.

---

## 3. Milestone 0 — Scaffold

**Goal:** empty but fully wired workspace; CI green on 3 OSes.

Steps:

1. `git init`; create the tree from §2 with placeholder `mod.ts` files exporting nothing.
2. Root + member `deno.json` files as specified. Each member:
   `{ "name": "@cobble/<name>", "version": "0.1.0", "exports": "./mod.ts" }`.
3. `scripts/check-layers.ts` as described; wire into CI.
4. `.github/workflows/ci.yml`: matrix `[ubuntu-latest, macos-latest, windows-latest]`; steps: setup
   Deno (pinned version), `deno fmt --check`, `deno lint`, `deno check .`,
   `deno run -A scripts/check-layers.ts`, `deno task test`.
5. One trivial test per package so the runner exercises all members.

**Done when:** CI passes on all three OSes; `deno task dev:server` starts and serves "Cobble"
placeholder HTML on localhost.

---

## 4. Milestone 1 — `@cobble/kernel`

**Goal:** a Cordis-style plugin kernel in ~500 lines, fully tested. This is the foundation for
"everything extends without changing the core." Follow the Cordis model (context tree + fibers +
revertible effects + inject/provide gating) but implement fresh — do not depend on the cordis npm
package.

### 4.1 Types (`src/types.ts`)

```ts
export type Disposer = () => void | Promise<void>;
export type EffectResult =
  | Disposer
  | Promise<Disposer>
  | Generator<Disposer, void>
  | AsyncGenerator<Disposer, void>;

export type PluginFn<C> = (ctx: Context, config: C) => void | Promise<void>;
export interface PluginObject<C> {
  name?: string;
  /** services this plugin requires before its body runs */
  inject?: string[];
  /** services this plugin will provide (for docs/introspection) */
  provide?: string[];
  /** Standard Schema (zod v4 qualifies) validated at fiber creation */
  Config?: StandardSchemaV1;
  apply: PluginFn<C>;
}
export type Plugin<C = unknown> = PluginFn<C> | PluginObject<C>;

export type FiberState = "pending" | "loading" | "active" | "failed" | "unloading" | "disposed";
```

### 4.2 Context (`src/context.ts`)

```ts
export class Context {
  // built-ins wired in constructor as ordinary services:
  //   ctx.registry (plugin registry), ctx.events, ctx.logger
  readonly fiber: Fiber; // the fiber this ctx belongs to
  extend(overrides?: object): Context; // Object.create(this) + overrides
  effect(cb: () => EffectResult, label?: string): Disposer;
  provide(name: string, value: unknown): Disposer; // implemented via effect()
  get<K extends keyof Context>(name: K): Context[K] | undefined; // undeclared-safe read
  plugin<C>(plugin: Plugin<C>, config?: C): Fiber; // tracked effect of caller's fiber
  inject(deps: string[], cb: (ctx: Context) => void | Disposer): Disposer; // scoped mini-plugin
  // events (delegated to ctx.events, registered through effect()):
  on<K extends keyof Events>(name: K, listener: Events[K], opts?: { prepend?: boolean }): Disposer;
  once<K extends keyof Events>(name: K, listener: Events[K]): Disposer;
  emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void;
  bail<K extends keyof Events>(name: K, ...args): ReturnType<Events[K]> | undefined;
  serial<K extends keyof Events>(name: K, ...args): Promise<ReturnType<Events[K]> | undefined>;
  parallel<K extends keyof Events>(name: K, ...args): Promise<void>;
  waterfall<K extends keyof Events>(name: K, initial, ...rest): Promise<Final>; // middleware next() chain
}
export interface Events {
  "internal/plugin"(fiber: Fiber): void; // fiber created/disposed
  "internal/status"(fiber: Fiber, prev: FiberState): void;
  "internal/service"(name: string, provider: Fiber | null): void;
  "internal/error"(error: unknown, fiber: Fiber | null): void;
}
```

Service access: implement `Context` with a `Proxy` in `Context.create()` whose `get` trap resolves
service names from the service store (walking realm visibility), so `ctx.llm` works and is typed via
declaration merging:

```ts
// in @cobble/ai:
declare module "@cobble/kernel" {
  interface Context {
    llm: LlmClient;
  }
}
```

Rules (implement exactly):

- Service reads resolve against the fiber's **committed snapshot** so a dependency remains readable
  during the reader's own teardown.
- Reading a service that the plugin did not declare in `inject` and that isn't a kernel built-in
  throws `KernelError("E_UNDECLARED_INJECT")` with a message naming the service and fiber — this
  enforces seam discipline. (`ctx.get()` is the escape hatch, returns `undefined`.)
- `ctx.provide` on an already-provided name: the new provision wins and dependents restart against
  it (provider identity = fiber uid, not value equality).

### 4.3 Effects (`src/effect.ts`)

`ctx.effect(cb, label?)`:

- Runs `cb`. If it returns a generator/async generator, iterate: each yielded value is a disposer
  appended to a local list; if iteration throws or the fiber's target epoch changed mid-load, run
  already-collected disposers in reverse and rethrow/stop.
- Prepend the final composite disposer to `fiber.disposables` (LIFO disposal).
- Returned disposer is idempotent (armed flag) and unregisters itself from the fiber list when
  called manually.
- Store `label` for introspection; `fiber.getEffects()` returns `{ label, children }[]`.

### 4.4 Fiber (`src/fiber.ts`)

State machine per Cordis: fields `uid` (monotonic int), `name`, `parent`, `ctx` (child context),
`inject`, `state`, `disposables`, `config`, `inertia` (in-flight transition promise).

- **Target epoch** = `"INACTIVE"` if any injected service lacks an ACTIVE provider, else the joined
  provider uids. Recompute on every `internal/service` change (`refresh()`).
- Transitions are inertial: `reload()`/`unload()` run to completion, then re-check target and chain
  if it moved.
- Teardown ordering: an unloading provider first withdraws its services (dependents begin their own
  teardown), **awaits dependents**, then runs its own disposables LIFO.
- Failed `apply` or config validation → state `failed`, error emitted on `internal/error`; never
  crashes siblings.
- `fiber.update(newConfig)`: re-validate, dispose, re-apply.
- `fiber.dispose()`: full teardown, state `disposed`, removed from registry.

### 4.5 Registry & events (`src/registry.ts`, `src/events.ts`)

- Registry maps plugin callback → fiber set; supports enumeration (for the UI's plugin inspector)
  and duplicate detection.
- Events: typed map via the merged `Events` interface; listener registration goes through
  `ctx.effect`; dispatch modes as in §4.2; `waterfall` passes `(payload, next)` middleware-style —
  used later for `loop/pre-step`, `tool/before`, etc.

### 4.6 Tests (must exist before M1 closes)

1. provide → inject gating: dependent's `apply` doesn't run until provider active; runs after.
2. Unload provider → dependent unloads first, can still read the service during its disposers.
3. Provider hot-swap → dependent restarts against new provider (epoch check).
4. Effect LIFO order; generator effect partial-failure rollback; idempotent disposers.
5. `ctx.plugin` cascade dispose (parent dispose kills subtree).
6. Undeclared service access throws; `ctx.get` doesn't.
7. Failed config validation → `failed` fiber, siblings unaffected.
8. Waterfall event chain order + short-circuit.

**Done when:** all above green on CI; kernel has zero dependencies besides `zod` (dev-only, for a
test schema) and stays under ~800 lines of `src/`.

---

## 5. Milestone 2 — `@cobble/ai`

**Goal:** one provider-agnostic chat API with streaming, tool calls, usage+cost, provider quirks
isolated per provider folder, OTel built in. Usable as a plain library (no kernel) _and_ as a plugin
providing `ctx.llm`.

### 5.1 Wire types (`src/types.ts`) — write these exactly

```ts
export interface ModelRef {
  provider: string;
  model: string;
} // e.g. {provider:"anthropic", model:"claude-sonnet-5"}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string } // base64
  | { type: "reasoning"; text: string; signature?: string } // provider thinking
  | { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }
  | {
    type: "tool-result";
    toolCallId: string;
    toolName: string;
    content: Array<
      { type: "text"; text: string } | { type: "image"; mediaType: string; data: string }
    >;
    isError?: boolean;
  };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ContentPart[];
  /** namespaced provider side-channel, e.g. { anthropic: { cacheControl: {type:"ephemeral"} } } */
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ChatRequest {
  model: ModelRef;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  maxOutputTokens?: number;
  temperature?: number;
  reasoning?: { effort: "off" | "low" | "medium" | "high" }; // mapped per provider
  abortSignal?: AbortSignal;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}
export interface Cost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
} // USD

export type FinishReason =
  | "stop"
  | "length"
  | "tool-calls"
  | "content-filter"
  | "aborted"
  | "error";

export type StreamEvent =
  | { type: "start"; model: ModelRef }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string; signature?: string }
  | { type: "tool-call-start"; id: string; toolCallId: string; toolName: string }
  | { type: "tool-call-delta"; id: string; argsTextDelta: string }
  | { type: "tool-call-end"; id: string; toolCallId: string; args: unknown } // parsed JSON
  | {
    type: "finish";
    finishReason: FinishReason;
    usage: Usage;
    cost: Cost;
    providerMetadata?: Record<string, unknown>;
  }
  | { type: "error"; error: AiError };

export interface ChatResponse {
  message: ChatMessage;
  finishReason: FinishReason;
  usage: Usage;
  cost: Cost;
}

export interface Provider {
  readonly id: string;
  models(): Promise<ModelInfo[]>;
  stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent>;
}
export interface ProviderEnv {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}
```

Rules: every stream is exactly `start`, then interleaved block lifecycles (each block: `*-start` →
zero+ `*-delta` → `*-end`, keyed by `id`), then exactly one `finish` or `error`. Tool-call args
stream as partial JSON text and are parsed at `tool-call-end` (use a tolerant partial-JSON
accumulator; on parse failure emit `error` with code `E_BAD_TOOL_JSON`).

`AiError` codes: `E_AUTH`, `E_RATE_LIMIT` (carries `retryAfterMs?`), `E_OVERLOADED`,
`E_CONTEXT_LENGTH`, `E_BAD_REQUEST`, `E_NETWORK`, `E_ABORTED`, `E_PROVIDER` (catch-all),
`E_BAD_TOOL_JSON`.

### 5.2 Model catalog (`src/catalog.ts`, `catalog-data.ts`)

```ts
export interface ModelInfo {
  ref: ModelRef;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  pricing?: {
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
  }; // USD
  supports: { tools: boolean; images: boolean; reasoning: boolean; promptCaching: boolean };
}
```

`catalog-data.ts` ships a static seed (current Anthropic/OpenAI/Gemini models with pricing —
populate from provider docs at implementation time and note the retrieval date in a comment).
`Catalog.refresh()` merges provider `models()` results; unknown models get `pricing: undefined`
(cost then reported as 0 with `costUnknown: true` surfaced in UI). `computeCost(usage, info)`
implements: cached input billed at cacheRead rate, cacheWrite at write rate, remainder at input
rate.

### 5.3 Client (`src/client.ts`)

```ts
export class LlmClient {
  registerProvider(p: Provider, env: ProviderEnv): Disposer;
  get catalog(): Catalog;
  stream(req: ChatRequest): AsyncGenerator<StreamEvent>; // resolves provider, retries, otel
  complete(req: ChatRequest): Promise<ChatResponse>; // collects stream
}
```

- Retry policy: on `E_RATE_LIMIT`/`E_OVERLOADED`/`E_NETWORK`/5xx before any content: exponential
  backoff `1s,2s,4s,8s` (+jitter, honor `retryAfterMs`), max 4 attempts; never retry after first
  content event; `E_ABORTED` passes through immediately.
- OTel (`src/otel.ts`): wrap each attempt in a span `chat <model>` with attrs `gen_ai.system`,
  `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, plus
  `cobble.cost.total`; counter metrics `cobble.ai.tokens` (by direction) and `cobble.ai.cost`. Use
  only `@opentelemetry/api`; with `OTEL_DENO=1` Deno exports it, otherwise no-op.

### 5.4 SSE utility (`src/sse.ts`)

`parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{event?: string; data: string}>` —
TextDecoderStream + line splitting per the SSE spec (handle `\r\n`, multi-line `data:`, comments,
`[DONE]`). All providers use this; no provider SDKs (raw `fetch` keeps bundle small, behavior
debuggable, and works identically in `deno desktop`).

### 5.5 Providers (one folder each; each maps request → HTTP, SSE → StreamEvent)

**anthropic/** (`POST {base}/v1/messages`, `anthropic-version: 2023-06-01`):

- system messages → top-level `system` array; `tool-result` parts → user-role `tool_result` blocks;
  reasoning ↔ `thinking` blocks (preserve `signature` for round-trip).
- `reasoning.effort` → `thinking: {type:"enabled", budget_tokens}` mapping off/low/med/high →
  disabled/2k/8k/16k (constants in one place).
- **Prompt caching (automatic):** unless `providerOptions.anthropic.cache = "off"`, apply
  `cache_control: {type:"ephemeral"}` to (a) last system block, (b) last tool spec, (c) the final
  content block of the last **two** user/tool messages. Also honor explicit per-message
  `providerOptions.anthropic.cacheControl`. Map returned
  `cache_creation_input_tokens`/`cache_read_input_tokens` into `Usage`.
- SSE mapping: `message_start`→`start` (+input usage), `content_block_start/delta/stop` per block
  type → block lifecycles, `message_delta`→ collect output usage/stop_reason,
  `message_stop`→`finish`. `stop_reason` map: `end_turn|stop_sequence`→stop, `max_tokens`→length,
  `tool_use`→tool-calls, `refusal`→content-filter.

**openai/** (Responses API, `POST {base}/v1/responses`):

- Map messages → Responses `input` items (`function_call`, `function_call_output`, `reasoning` items
  with `encrypted_content` round-trip); `reasoning.effort` → `reasoning: {effort}`; tools →
  `{type:"function", name, parameters, strict:true}` (schemas must set `additionalProperties:false`
  — the `ai` layer's JSON-schema emitter guarantees this).
- SSE mapping: `response.output_item.added`(function_call)→tool-call-start;
  `response.function_call_arguments.delta`→tool-call-delta; `response.output_text.delta`→text-delta;
  `response.reasoning_summary_text.delta`→reasoning-delta; `response.completed`→finish (usage from
  `response.usage`, incl. `cached_tokens`, `reasoning_tokens`).

**google/** (`POST {base}/v1beta/models/{model}:streamGenerateContent?alt=sse`):

- messages → `contents` (roles user/model; system → `systemInstruction`); tools →
  `[{functionDeclarations}]`; tool results → `functionResponse` parts; `reasoning.effort` →
  `generationConfig.thinkingConfig.thinkingBudget` (same tier constants); map `usageMetadata` (incl.
  `cachedContentTokenCount`, `thoughtsTokenCount`).
- Gemini function calls arrive whole (not streamed): emit start/end pair with parsed args;
  synthesize `toolCallId` as `${toolName}_${ulid()}` and track order for matching results back
  (Gemini matches by name+order).

**openai-compat/** — Chat Completions dialect (`POST {base}/chat/completions`), because it's the
lowest common denominator for Ollama/LM Studio/Groq/DeepSeek/OpenRouter. Configurable
`{ id, baseUrl, apiKey?, models: ModelInfo[] }` (models from settings, no discovery assumed; if
`GET {base}/v1/models` succeeds, merge). Standard `choices[].delta` SSE mapping; tolerate missing
usage (emit zeros + `costUnknown`).

### 5.6 Kernel plugin (`src/plugin.ts`)

`aiPlugin`: `inject: ["settings", "credentials"]`, provides `ctx.llm`. Reads provider configs from
settings (`settings.providers`), credentials from `ctx.credentials`, registers the four providers
(openai-compat once per configured endpoint), re-registers on settings change (listen
`settings/changed`). All registrations via `ctx.effect`.

### 5.7 Tests

- Fixture-driven: `test/fixtures/<provider>/<case>.sse` files (recorded or hand-written streams:
  text-only, tool-call, parallel tool calls, thinking+text, error mid-stream, usage-with-cache). A
  `FixtureFetch` stub feeds them; assert exact `StreamEvent[]` snapshots (`t.assertSnapshot`).
- Request-shape tests: given a canonical `ChatRequest` (system + history + tools + reasoning),
  snapshot each provider's HTTP body JSON. This is where cache_control placement, strict schemas,
  thinking round-trip are pinned.
- Cost math unit tests incl. cache tiers. Retry tests with fake timers (`@std/testing/time`).
- Optional live smoke tests behind `COBBLE_LIVE_TEST=1` + real keys, excluded from CI.
- `MockProvider` (scripted responses, exported from `@cobble/ai/testing`) — used by every higher
  layer's tests.

**Done when:** all four providers pass fixture + request-shape tests; `LlmClient` streams end-to-end
against MockProvider; cost totals verified.

---
## 6. Milestone 3 — `@cobble/loop`

**Goal:** the minimal agent loop: tools in, model out, feedback cycle until done. Knows nothing about files, sessions, or UI — those attach through seams.

### 6.1 Tools (`src/tool.ts`)

```ts
export interface ToolDef<P = unknown> {
  name: string;                       // ^[a-z][a-z0-9_]*$
  description: string;                // model-facing
  label?: string;                     // human-facing ("Read file")
  parameters: z.ZodType<P>;
  readOnly?: boolean;                 // permission fast-path
  concurrency?: "parallel" | "sequential";   // default parallel
  /** one-line human summary of a call, for collapsed UI cards */
  summarize?: (args: P) => string;
  execute(args: P, tctx: ToolContext): Promise<ToolResult>;
}
export interface ToolContext {
  toolCallId: string;
  signal: AbortSignal;
  cwd: string;
  onProgress(update: { text?: string; data?: unknown }): void;
  /** structured question to the human; resolves with their answer (core wires this to the UI) */
  ask(req: AskRequest): Promise<AskAnswer>;
  /** the loop-scoped kernel context — tools can reach injected services */
  ctx: Context;
}
export interface ToolResult {
  content: Array<{type:"text";text:string}|{type:"image";mediaType:string;data:string}>;
  isError?: boolean;
  /** structured detail for UI rendering (diffs, tables); never sent to the model */
  detail?: unknown;
}
export function defineTool<P>(def: ToolDef<P>): ToolDef<P>;  // identity + name/schema validation
```

Layering note: `AskRequest`/`AskAnswer` are **declared in this package** (`src/tool.ts`, shapes in §8.1) because `ToolContext.ask` references them and loop cannot import core; core implements the service behind them and re-exports the types.

Execution rules: `execute` may throw — the loop converts any thrown error into `ToolResult{ isError:true, content:[text: message]}` so the model can recover. Args are validated with `parameters` before execute; validation failure returns an isError result naming the bad field (model self-corrects). JSON Schema for the wire: `z.toJSONSchema(parameters)` post-processed to guarantee `additionalProperties:false` and a top-level `type:"object"`.

`ToolRegistry` (provided by this package's plugin as `ctx.tools`):

```ts
export interface ToolRegistry {
  register(tool: ToolDef): Disposer;        // via ctx.effect; duplicate name replaces + warns
  get(name: string): ToolDef | undefined;
  list(filter?: { names?: string[] }): ToolDef[];
}
```

### 6.2 The loop (`src/loop.ts`)

Turn/step model: a **turn** opens on user input and closes when the model finishes without tool calls (or is aborted/errored); each **step** = one `llm.stream()` call + execution of the tool calls it produced.

```ts
export interface LoopOptions {
  model: ModelRef;
  systemPrompt: string;
  messages: ChatMessage[];              // prior history (already projected)
  tools: ToolDef[];
  maxSteps?: number;                    // default 100; hitting it emits error E_MAX_STEPS
  reasoning?: ChatRequest["reasoning"];
  signal: AbortSignal;
  cwd: string;
}
export type LoopEvent =
  | { type: "turn-start"; turnId: string }
  | { type: "step-start"; stepId: string; index: number }
  | { type: "model"; event: StreamEvent }                    // pass-through of ai events
  | { type: "tool-start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool-progress"; toolCallId: string; update: {text?: string; data?: unknown} }
  | { type: "tool-end"; toolCallId: string; result: ToolResult; durationMs: number }
  | { type: "step-end"; stepId: string; usage: Usage; cost: Cost }
  | { type: "messages"; appended: ChatMessage[] }            // canonical additions to history
  | { type: "turn-end"; reason: "completed" | "aborted" | "error" | "max-steps"; error?: unknown };

export function runTurn(ctx: Context, opts: LoopOptions): AsyncGenerator<LoopEvent>;
```

Algorithm (implement exactly):
1. Emit `turn-start`. Loop steps while under `maxSteps`:
2. Build `ChatRequest` from options + accumulated messages. Pass it through waterfall hook **`loop/pre-step`** `(req, next)` — plugins may mutate (compaction, context injection, prompt-cache tuning).
3. Stream via `ctx.llm.stream`, re-emitting each event wrapped in `{type:"model"}`. Accumulate the assistant message from block events.
4. On `finish` with no tool calls → append assistant message, emit `messages`, `step-end`, `turn-end(completed)`.
5. With tool calls: append assistant message; for each call run waterfall **`tool/before`** `({call, tool}, next)` — a plugin may return `{deny: string}` (becomes isError result without executing; this is the permission seam) or mutate args. Execute all `parallel` tools concurrently (`Promise.allSettled`), `sequential` ones in order after them. Each execution: emit tool-start / forward onProgress as tool-progress / emit tool-end. Run waterfall **`tool/after`** `({call, result}, next)`.
6. Append one `tool` role message containing all tool-result parts (order = call order), emit `messages`, `step-end`; continue.
7. Abort (signal) at any point: cancel in-flight stream + tool signals, append whatever partial assistant content exists, emit `turn-end(aborted)`.
8. **Steering:** the generator object exposes `steer(parts: ContentPart[])` and `followUp(parts: ContentPart[])` (see AgentHandle). Steered content is injected as a `user` message **immediately after the current step's tool results** (mid-turn, same turn); followUp queues a new turn after this one ends.

### 6.3 AgentHandle (`src/agent.ts`)

Stateful wrapper the app layer drives:

```ts
export class AgentHandle {
  constructor(ctx: Context, base: Omit<LoopOptions, "messages" | "signal">);
  readonly state: "idle" | "running";
  readonly messages: ChatMessage[];
  prompt(parts: ContentPart[]): AsyncGenerator<LoopEvent>;  // throws if running
  steer(parts: ContentPart[]): void;      // if running: mid-turn inject; if idle: same as prompt
  followUp(parts: ContentPart[]): void;   // queue next turn
  abort(): void;
  waitForIdle(): Promise<void>;
}
```

### 6.4 Events/hooks declaration (`src/events.ts`)

Merge into kernel `Events`: `"loop/pre-step"`, `"tool/before"`, `"tool/after"`, plus notification events `"loop/turn-start"`, `"loop/turn-end"` (emitted alongside generator events for passive observers).

### 6.5 Tests

Scripted `MockProvider` scenarios: single text reply; one tool call then reply; parallel calls (assert concurrency via timestamps); sequential tool ordering; tool throw → isError → model retry; invalid args → validation isError; abort mid-stream and mid-tool (assert signals fired, partial message kept); steer mid-turn (message lands after tool results, same turn); followUp (new turn); maxSteps; `tool/before` deny; `loop/pre-step` mutation visible in request.

**Done when:** all scenarios green; loop package has no imports from core/skills/agent.
---

## 7. Milestone 4 — `@cobble/core` part 1: paths, settings, sessions, permissions, built-in tools

### 7.1 Paths & settings

`ctx.paths` (no deps): resolves `COBBLE_HOME` (default `~/.cobble`) and exposes `home`, `sessions`,
`skills`, `extensions`, `agents`, `logs`, `kv` (KV db file path), `settingsFile`, `credentialsFile`,
`mcpFile`. Creates directories on first access.

`ctx.settings`: typed, zod-validated `settings.json` with atomic writes (write temp + rename), live
`watch` (fs watcher) emitting `"settings/changed"(next, prev)`. Schema (v1):

```ts
{
  version: 1,
  theme: "system" | "light" | "dark",
  defaultProfile: string,               // "general"
  providers: {
    anthropic?: { baseUrl?: string },
    openai?: { baseUrl?: string },
    google?: { baseUrl?: string },
    compat?: Array<{ id: string; baseUrl: string; models: ModelInfo[] }>
  },
  permissions: { mode: "ask" | "acceptEdits" | "readOnly"; rules: PermissionRule[] },
  compaction: { auto: boolean; thresholdRatio: number /*0.8*/; keepTailTokens: number /*30000*/ },
  telemetry: { enabled: boolean },
  ui: { fontSize: number /*13*/ }
}
```

`ctx.credentials`: `get(providerId) / set / delete / list`, backed by `credentials.json` written
with mode 0o600 (on Windows, rely on user-profile ACLs; note in code). Interface is a seam — an
OS-keychain implementation can replace it later without callers changing.

### 7.2 Sessions (`src/sessions/`)

**JSONL record format** (`records.ts`) — one JSON object per line, append-only, never rewritten:

```ts
type SessionRecord =
  & { v: 1; id: string; parentId: string | null; sessionId: string; ts: string /*ISO*/ }
  & (
    | { type: "session-meta"; title?: string; profile: string; model: ModelRef; cwd: string }
    | {
      type: "user";
      message: ChatMessage;
      attachments?: Array<{
        kind: "image" | "pasted-text";
        label: string; // "[Image 1]", "[Pasted text #3 +225 lines]"
        mediaType?: string;
        bytes?: number;
        lines?: number;
      }>;
    }
    | { type: "assistant"; message: ChatMessage; usage: Usage; cost: Cost; stepId: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }
    | { type: "tool-result"; toolCallId: string; result: ToolResult }
    | { type: "ask"; askId: string; request: AskRequest }
    | { type: "ask-answer"; askId: string; answer: AskAnswer }
    | {
      type: "permission-request";
      permId: string;
      toolName: string;
      summary: string;
      args: unknown;
    }
    | {
      type: "permission-answer";
      permId: string;
      decision: "allow-once" | "allow-always" | "deny";
    }
    | {
      type: "summary";
      text: string;
      coversUpTo: string /*record id*/;
      trigger: "auto" | "manual";
    }
    | { type: "model-change"; model: ModelRef; reasoning?: "off" | "low" | "medium" | "high" } // /model or UI picker
    | { type: "turn"; phase: "start" | "end"; reason?: string }
    | { type: "info"; level: "info" | "warn" | "error"; text: string } // model-invisible notes
  );
```

The `id`/`parentId` chain forms a **tree in one file** (branching = appending with an older
`parentId`); the "current tip" is tracked in KV. **Invariant: everything the model sees is
reconstructible from these records** — the projection function is the only path to a
`ChatMessage[]`.

`SessionStore` (`ctx.sessions`):

```ts
interface SessionStore {
  create(meta: { profile: string; model: ModelRef; cwd?: string }): Promise<SessionInfo>;
  // cwd defaults to ~/Cobble (created on demand) — non-technical users never pick a folder;
  // the new-session UI offers an optional folder picker for project work (§12.5)
  append(
    sessionId: string,
    rec: Omit<SessionRecord, "id" | "ts" | "sessionId" | "v">,
  ): Promise<SessionRecord>;
  read(sessionId: string): Promise<SessionRecord[]>;
  list(opts?: { limit?: number }): Promise<SessionInfo[]>; // from KV index (id, title, profile, ts, cost)
  delete(sessionId: string): Promise<void>;
  setTip(sessionId: string, recordId: string): Promise<void>; // for branching/rewind
  project(sessionId: string): Promise<{ messages: ChatMessage[]; totalCost: Cost; usage: Usage }>;
}
```

`projection.ts` — `project()` walks root→tip along parent links, then: drop `info`; fold
tool-call/result records into their messages; **apply the latest `summary` on the path**: records at
or before `coversUpTo` are replaced by one user-role message `"<conversation summary>\n{text}"`
(tail after `coversUpTo` kept verbatim); ask/permission records become compact text parts in the
transcript (`Q:`/`A:` lines) so the model remembers answers. Session title: first user message
truncated to 60 chars; regenerated by compaction summary if present.

A `sessionRecorderPlugin` subscribes to a running `AgentHandle`'s LoopEvents and appends the
corresponding records — the loop itself stays persistence-free.

### 7.3 Permissions (`src/permissions/`)

```ts
interface PermissionRule {
  tool: string;
  specifier?: string;
  action: "allow" | "deny" | "ask";
}
// specifier grammar: glob on the tool's canonical specifier string:
//   shell   → the command line          e.g. { tool:"shell", specifier:"git *", action:"allow" }
//   write/edit → resolved absolute path e.g. { tool:"write", specifier:"~/Documents/**" }
//   fetch   → URL host                  e.g. { tool:"fetch", specifier:"*.github.com" }
//   mcp tools → full namespaced name    e.g. { tool:"mcp__linear__*" }
interface PermissionService {
  check(
    toolName: string,
    specifier: string | undefined,
    meta: { readOnly: boolean },
  ): "allow" | "deny" | "ask";
  request(
    req: {
      toolName: string;
      specifier?: string;
      summary: string;
      args: unknown;
      sessionId: string;
    },
  ): Promise<"allow-once" | "allow-always" | "deny">; // resolves when a UI answers
  addRule(rule: PermissionRule, scope: "session" | "persistent"): Disposer;
}
```

Evaluation order: explicit `deny` rules → explicit `allow` → mode defaults (`readOnly` tools
auto-allow in every mode; `acceptEdits` auto-allows write/edit under the session `cwd`; otherwise
`ask`). The permission plugin registers a **`tool/before`** waterfall hook that calls `check`; on
`"ask"` it appends a `permission-request` record, emits runtime event `"permission/pending"(req)`
(the app bridges this to the UI), awaits the answer, appends `permission-answer`, converts
`allow-always` into a persisted rule (tool + generalized specifier, e.g. the command's first token +
`*`). Timeout: none — a pending permission simply parks the turn (abort still works).

### 7.4 Built-in tools (`src/tools/`) — exact specs

All are `defineTool`s registered by `coreToolsPlugin` (inject: `["tools", "permissions", "paths"]`).
Paths resolve relative to `tctx.cwd`; reject paths escaping cwd unless permission rule allows. Every
tool sets `summarize` (used by collapsed UI cards) as noted.

- **`read`** `{ path, offset?: number, limit?: number }` → numbered lines (`cat -n` style), max 2000
  lines / 50KB per call with truncation notice; images (png/jpg/gif/webp) return an image part.
  readOnly. Summarize: `path`.
- **`write`** `{ path, content }` → creates/overwrites; requires prior `read` of existing files
  ("blind overwrite" guard: keep per-session set of read paths). Summarize: `path (+N lines)`.
- **`edit`** `{ path, oldText, newText, replaceAll?: boolean }` → exact unique-match replacement; on
  non-unique or no match, isError naming the problem. Result `detail` carries a unified diff for UI.
  Summarize: `path`.
- **`ls`** `{ path?, depth?: 1 }`; **`glob`** `{ pattern, path? }` (via `@std/fs` expandGlob, sorted
  by mtime); **`grep`** `{ pattern, path?, glob?, ignoreCase?, maxMatches?: 200 }` — pure-Deno
  recursive regex search (skip `.git`, binaries >1MB, honor `.gitignore` via simple parser). All
  readOnly.
- **`shell`** `{ command, cwd?, timeoutMs?: 120000 }` → `Deno.Command` with `sh -c` / `cmd /c` per
  platform; merged stdout+stderr, tail-truncated to 30KB; kills process tree on timeout/abort (use
  process group on POSIX, taskkill /T on Windows). Specifier for permissions = `command`. Summarize:
  first 60 chars of command.
- **`fetch`** `{ url, method?: "GET", headers?, body? }` → text/JSON responses truncated to 100KB;
  HTML converted to markdown-ish text (strip tags, keep links). Specifier = host. readOnly.
- **`ask_user`** — see §8.1.

Tests: each tool has unit tests in a temp dir (`Deno.makeTempDir`); permission hook tests (deny
short-circuits before execute; ask flow resolves via a fake answerer); projection round-trip test:
run a scripted turn through recorder → project → assert exact `ChatMessage[]`; branching test
(setTip to older record, append, project follows new branch).

**Done when:** a headless script (`packages/core/examples/headless.ts`) can run a multi-tool turn
against MockProvider with permissions in "ask" mode auto-answered, producing a JSONL file whose
projection round-trips.

---

## 8. Milestone 5 — `@cobble/core` part 2: ask-user, slash commands, compaction, extensions, cron, MCP

### 8.1 `ask_user` tool + AskService

```ts
interface AskRequest {
  questions: Array<{
    id: string;
    question: string;
    header?: string; // header ≤ 12 chars, chip label
    kind: "select" | "multiselect" | "text" | "confirm";
    options?: Array<{ label: string; description?: string }>; // for select kinds, 2–6 options
    allowOther?: boolean; // renders "Other…" free-text
  }>;
}
interface AskAnswer {
  answers: Record<string, { selected?: string[]; text?: string }>;
}
```

Tool `ask_user` (readOnly, auto-allowed): validates, calls `tctx.ask(req)` → AskService appends
`ask` record, emits `"ask/pending"(askId, req, sessionId)` runtime event, awaits answer (arrives via
app layer → `askService.answer(askId, answer)`), appends `ask-answer`, returns the answers formatted
as text to the model. This is the primary non-technical-user interaction seam; option `description`s
are shown as secondary text in the UI.

### 8.2 Slash command registry (`src/commands/`) — unix-style with subcommands

```ts
interface CommandSpec {
  name: string; // "skill"
  description: string;
  subcommands?: CommandSpec[]; // "add" | "remove" | "list" | …
  args?: Array<
    {
      name: string;
      description: string;
      required?: boolean;
      variadic?: boolean;
      complete?: (prefix: string, ctx: Context) => Promise<string[]>;
    }
  >;
  run?: (
    invocation: {
      args: string[];
      flags: Record<string, string | boolean>;
      sessionId: string;
      ctx: Context;
    },
  ) => Promise<CommandOutcome>;
}
type CommandOutcome =
  | { kind: "message"; text: string } // rendered as system note in thread
  | { kind: "prompt"; parts: ContentPart[] } // becomes a user turn (skills use this)
  | { kind: "ui"; view: string; props?: unknown }; // open a UI surface (settings, etc.)
interface CommandService {
  register(spec: CommandSpec): Disposer;
  list(): CommandSpec[];
  parse(input: string): ParsedCommand | null; // tokenizer: quotes, --flags, subcommand walk
  execute(input: string, sessionId: string): Promise<CommandOutcome>;
}
```

Provided as `ctx.commands`. Built-in commands registered here: `/help`, `/model [provider/model]`
(appends a `model-change` record; the session's effective model = latest `model-change` on the path,
else `session-meta` — projection and AgentHandle both honor this), `/compact [instructions]`,
`/session list|new|resume <id>|delete <id>|branch`, `/permissions list|add|remove|mode`, `/cost`.
Later milestones add `/skill`, `/agent`, `/mcp`, `/cron`, `/extension`. Completion powers the UI
popup (M9).

### 8.3 Compaction (`src/compaction/`)

- `Compactor.compact(sessionId, instructions?)`: project session → build summarization request
  (fixed prompt template stored in `compactor.ts`: sections _Goal, State, Key decisions,
  Files/artifacts touched, Open questions, Next steps_, user `instructions` appended) → call
  `ctx.llm.complete` with the session's model → append `summary` record with `coversUpTo` = the
  record id such that the kept tail ≈ `settings.compaction.keepTailTokens` (estimate tokens as
  chars/4; keep whole messages; never split a step; never place the boundary between an assistant
  tool-call message and its results).
- Auto trigger: a `loop/pre-step` hook estimates projected tokens; if >
  `thresholdRatio × contextWindow` (from catalog) → run compact before the step, then rebuild the
  request. Emits `"compaction/done"(sessionId, trigger)`.
- Waterfall seam `"compaction/prompt"` lets plugins customize the summary prompt.
- `/compact [instructions]` calls it manually.
- Tests: boundary selection (never splits tool call/result), projection-after-summary, auto-trigger
  with a tiny fake contextWindow.

### 8.4 Extension system (`src/extensions/`) — self-extension seam

An extension = directory `~/.cobble/extensions/<name>/` containing:

```
manifest.json   { "name": "…", "version": "0.1.0", "description": "…",
                  "entry": "main.ts", "enabled": true }
main.ts         export default plugin (kernel Plugin shape, may register tools/commands/hooks)
```

`ExtensionLoader` (`ctx.extensions`):

- `scan()` on boot + fs-watch the extensions dir; for each enabled manifest:
  `import(toFileUrl(entry) + "?v=" + mtime)` (cache-buster), then `ctx.plugin(mod.default)` under a
  dedicated parent fiber per extension.
- `reload(name)`: dispose fiber → re-import → re-plugin (kernel effects make this safe).
  `disable(name)` = dispose + manifest flag.
- Errors → `failed` fiber + `"extension/error"` event + info record in active session; never crash
  the app.
- **Agent authoring tools** (registered by this plugin):
  `extension_create { name, description, code }` — validates code contains a default export via a
  dry `import` in a `data:` URL sandbox check, writes the directory, then **asks permission** (via
  PermissionService, summary: "Create extension '<name>' that can register new tools") before first
  load; `extension_list`, `extension_remove`, `extension_reload`. This plus skills authoring (M6) is
  how the agent "builds its own tools."
- Security stance (document in `docs/extension-api.md`): extensions run in-process with full app
  permissions in v1; the permission prompt at install is the trust boundary. The `ctx.get`/inject
  discipline still applies. (Process isolation via Workers is on the roadmap, §17.)
- Commands: `/extension list|reload <name>|disable <name>|enable <name>|remove <name>`.
- Tests: fixture extension registering a tool; hot-reload swaps behavior; broken extension fails
  inert; disposal removes its tool from the registry.

### 8.5 Cron / autonomous tasks (`src/cron/`)

```ts
interface CronJob {
  id: string;
  name: string;
  schedule:
    | string /* cron expr */
    | { at: string /* ISO, one-shot */ };
  prompt: string;
  profile: string;
  cwd: string;
  enabled: boolean;
  lastRun?: { ts: string; sessionId: string; status: "ok" | "error" };
}
interface CronService {
  add(job: Omit<CronJob, "id" | "lastRun">): Promise<CronJob>;
  update(id: string, patch: Partial<CronJob>): Promise<void>;
  remove(id: string): Promise<void>;
  list(): Promise<CronJob[]>;
  runNow(id: string): Promise<string /* sessionId */>;
}
```

- Jobs persisted in KV (`["cron", id]`). Scheduler: on boot and on change, compute each enabled
  job's next fire with `croner`; a single `setTimeout` chain per job (via effect, disposed on
  unload). Missed while app closed: if `now - nextExpected < 24h`, run once on boot (record
  `trigger:"catch-up"` info record); else skip. One-shot jobs disable themselves after running.
- A run = headless turn: new session (profile's model/system prompt/tools per M10 scoping),
  permissions mode forced to rules-only (`ask` ⇒ `deny` with info record — autonomous runs never
  block on a human), maxSteps 50. Result → `"cron/completed"(job, sessionId, status)` event; app
  layer surfaces an OS notification + inbox badge.
- Agent-facing tools: `schedule_task { name, schedule | at, prompt }` (permission-gated, action
  summary shows the schedule in plain words via cron→text helper), `list_scheduled`,
  `cancel_scheduled`. Commands: `/cron list|add|remove|run <id>|enable|disable`.
- Tests: fake clock scheduling; catch-up logic; job CRUD round-trip; headless run with MockProvider
  auto-denying permissions.

### 8.6 MCP client (`src/mcp/`)

Config file `~/.cobble/mcp.json` (same shape as Claude Code's, for familiarity):

```jsonc
{
  "mcpServers": {
    "linear": { "type": "http", "url": "https://mcp.linear.app/mcp", "headers": {} },
    "files": { "command": "npx", "args": ["-y", "some-mcp"], "env": { "TOKEN": "${MY_TOKEN}" } }
  }
}
```

- `McpService` (`ctx.mcp`): for each entry create an SDK `Client` with `StdioClientTransport` (spawn
  command; kill on dispose) or `StreamableHTTPClientTransport`; `${VAR}` expansion from env; connect
  lazily on first use + eagerly at boot with 10s timeout; exponential reconnect (max 5 min
  interval); status per server: `connected | connecting | failed(reason) | disabled`.
- **Tools bridge:** on connect, `client.listTools()` → register each as a `ToolDef` named
  `mcp__<server>__<tool>` (description/schema passed through; execute proxies `callTool`; result
  content mapped text/image; MCP errors → isError). Registration via effect ⇒ disconnect cleanly
  unregisters. Subscribe to `notifications/tools/list_changed` → re-register.
- **Prompts bridge:** `listPrompts()` → register slash commands `/mcp:<server>:<prompt>` producing
  `{kind:"prompt"}` outcomes.
- MCP tool permissions: default `ask` per server the first time, `allow-always` persists rule
  `mcp__<server>__*`.
- Commands: `/mcp list|add <name> <url|command…>|remove|enable|disable|reload` (add writes
  mcp.json).
- OAuth for HTTP servers: implement the SDK's OAuth provider hook — open system browser
  (`Deno.Command("open"/"xdg-open"/"cmd /c start")`), loopback redirect server on a random port,
  tokens stored via `ctx.credentials` under `mcp:<server>`.
- Tests: in-repo fixture MCP server (SDK server over stdio) exposing `echo` tool + one prompt;
  connect/list/call/kill/reconnect; tool registration disposal.

**Done when:** headless example runs with a fixture MCP server's tool + a cron job firing on a fake
clock + an extension-registered tool, all in one turn; `/help` lists all registered commands with
subcommands.

---

## 9. Milestone 6 — `@cobble/skills`

**Goal:** Agent Skills-standard SKILL.md support: load, list, invoke, author.

### 9.1 Format (`docs/skill-format.md` + `src/format.ts`)

A skill = directory containing `SKILL.md` (+ optional `references/`, `scripts/`, other files).
Frontmatter (YAML, parsed with `@std/front-matter`), zod-validated:

```yaml
name: brainstorm # ^[a-z0-9-]+$, must match directory name
description: Structured brainstorming with divergent/convergent phases # required, ≤1024 chars
argument-hint: "[topic]" # optional, shown in slash popup
disable-model-invocation: false # true ⇒ user-only (/name)
user-invocable: true # false ⇒ model-only
allowed-tools: [read, fetch] # optional allowlist while skill is active-in-turn
metadata: {} # free-form
```

Body = markdown instructions. Supporting files referenced relatively; the invocation context tells
the model the skill's absolute directory.

### 9.2 Loader (`src/loader.ts`)

Sources, later wins on name conflict: built-in (`packages/skills/builtin/` — ship two: `brainstorm`,
`summarize-file` as living examples) → user `~/.cobble/skills/` → project `<cwd>/.cobble/skills/`.
Fs-watch user+project dirs; hot reload = re-scan (pure data, no fibers needed). `ctx.skills`:
`list(): SkillMeta[]`, `get(name)`, `readBody(name)`, `create/update/remove`.

### 9.3 Wiring (`src/invoke.ts`, `src/plugin.ts`)

- **Discovery:** `loop/pre-step` hook injects into the system prompt a `<available-skills>` block:
  one line per model-invocable skill (`name — description`), capped at 100 skills.
- **Model invocation:** tool `skill { name, args?: string }` (readOnly): returns SKILL.md body +
  `Skill directory: <abs path>` + args, as the tool result. If `allowed-tools` present, a
  turn-scoped `tool/before` hook warns-and-denies tools outside the list until turn end.
- **User invocation:** each user-invocable skill registers `/name` (via `ctx.commands`) producing
  `{kind:"prompt", parts:[skill body + args]}`.
- **Authoring:** tool `skill_create { name, description, instructions, files?: [{path, content}] }`
  (permission-gated, summary "Create skill '<name>'"), `skill_update`, `skill_remove`, `skill_list`.
  Commands: `/skill list|show <name>|new <name>|remove <name>|reload`.

Tests: frontmatter validation errors are reported not thrown; conflict precedence; system-prompt
block snapshot; `/name` command registration + disposal on file deletion; skill tool round-trip.

**Done when:** in the headless example, the model can list, invoke, and create a skill that then
appears in the next turn's `<available-skills>`.

---

## 10. Milestone 7 — `@cobble/agent` (profiles)

**Goal:** named agent identities scoping model, prompt, tools, skills, MCP, permissions.

### 10.1 Profile format (`docs/profile-format.md`)

A profile = directory `~/.cobble/agents/<name>/` containing **`agent.yml`** (all configuration) and
**`prompt.md`** (the system prompt body). Built-ins ship in `packages/agent/builtin/` and are copied
to the user dir on first boot so users can edit them. Parse YAML with `jsr:@std/yaml`; validate with
zod (unknown keys → warning, not error, for forward compatibility).

```yaml
# agent.yml
name: coding # must match directory name
description: Software engineering assistant
icon: code # icon token (see UI icon set)
color: "#5E6AD2" # accent for the profile badge
model: { provider: anthropic, model: claude-sonnet-5 }
reasoning: medium # off|low|medium|high
prompt: prompt.md # path relative to the profile dir (or inline: "literal text")
tools: # OPTIONAL tools added on top of the locked base set (§10.2)
  - shell
  - "mcp__*"
skills: ["*"] # globs against skill names (built-in skills always included)
mcp: ["*"] # which mcp.json servers to connect for this profile
agentsMd: true # read AGENTS.md chain (default true)
permissionMode: ask # overrides settings default
extraRules: # additional PermissionRules (this is how a profile restricts)
  - { tool: shell, action: deny }
```

**Assembled system prompt** (in this order; built fresh at every step inside `loop/pre-step` so
edits apply live):

1. `prompt.md` body
2. Environment block (cwd, platform, date, profile name)
3. **AGENTS.md chain** (§10.3)
4. `<available-skills>` block (from M6)

Built-in profiles (write real content, 150–400 words each, succinct imperative tone). All have the
base capability set (§10.2); differences are _additions_ and _permission rules_:

- **general** — balanced default; adds shell + fetch + all MCP; emphasizes ask_user for ambiguity.
- **coding** — adds shell + all MCP; engineering conventions, prefers edit over write, runs tests.
- **research** — adds fetch + MCP; citations, structured summaries; `extraRules` deny shell;
  write/edit permitted only under cwd (`acceptEdits`-style rule) for saving notes.
- **office** — adds fetch + MCP; documents, scheduling, drafting tone; ask_user liberally; denies
  shell.
- **home** — plain-language helper; adds fetch only; very low jargon; denies shell; asks before any
  file write.

### 10.2 Locked base capabilities + scoping (`src/scope.ts`)

**Base capability set — always present in every profile, not removable and not listed in `tools`:**

- File operations: `read`, `write`, `edit`, `ls`, `glob`, `grep`
- `ask_user` and `skill` (skill invocation)
- Session/JSONL persistence, compaction, slash commands — infrastructure, active regardless of
  profile
- MCP client infrastructure (which _servers_ connect is per-profile via `mcp:`, but MCP support
  itself cannot be turned off)
- All **built-in skills** (`packages/skills/builtin/`) — included regardless of the `skills:` globs

Export `BASE_TOOLS: string[]` from `@cobble/agent` as the single authority; the settings UI renders
these locked (§13.2). Restricting behavior is done with permission rules (deny/ask), never by
removing base tools — so every profile can always operate on files when the user permits it.

`ctx.agents` service: `list()`, `get(name)`, `create/update/remove` (writes `agent.yml` +
`prompt.md`), `resolve(name): ResolvedProfile` where resolution = `BASE_TOOLS` ∪ expansion of
`tools:` globs against `ctx.tools.list()`, built-in skills ∪ `skills:` glob expansion, and the
selected MCP servers. **Sessions bind a profile at creation** (recorded in `session-meta`); the app
builds each `AgentHandle` with the resolved tool subset and assembled prompt. Switching profile
mid-session = starting a new session (UI enforces). Profile file edits hot-apply to new sessions
(fs-watch the agents dir, emit `"agents/changed"`).

Commands: `/agent list|use <name>|show <name>|new <name>|edit <name>|remove <name>` (`use` sets the
default for new sessions; `new` runs an ask_user-driven interview in-thread to fill `agent.yml`,
then writes both files).

### 10.3 AGENTS.md project instructions (`src/agents-md.ts`)

Standard harness behavior: additional instructions read from `AGENTS.md` files and injected into the
system prompt (§10.1 order). Discovery, concatenated top-down (global first, nearest-to-cwd last so
more specific instructions win):

1. `~/.cobble/AGENTS.md` (global, user-wide)
2. Every `AGENTS.md` on the path from the filesystem root (stop at `$HOME` boundary) down to the
   session `cwd`, e.g. `~/proj/AGENTS.md` then `~/proj/sub/AGENTS.md`

Each file is prefixed with a header line `Instructions from <path>:`; total cap 40k chars (truncate
oldest-first with a truncation notice). Files are re-read every step (cheap; enables live editing
mid-session) with a 5s mtime cache. `agentsMd: false` in a profile skips the chain. Also record
which files were loaded as an `info` record once per session (auditable).

Tests: glob resolution incl. locked base union (a profile with `tools: []` still resolves all
BASE_TOOLS); builtin copy-on-first-boot; YAML validation (bad file → profile listed as invalid, not
crash); AGENTS.md chain order + cap + `agentsMd: false`; research profile: shell absent from
optional expansion is irrelevant — assert shell _denied by rule_ while `read` works.

**Done when:** headless example runs the same prompt under `coding` vs `home` showing different
resolved tool sets (base always present), and an `AGENTS.md` placed in the cwd visibly alters the
assembled system prompt snapshot.

---
## 11. Milestone 8 — `apps/desktop`: shell, server, protocol

**Goal:** the app boots as a real desktop window (and as `--server` in a browser), with the full UI↔harness protocol working end-to-end for a plain streamed conversation.

### 11.1 Process & boot (`main.ts`, `src/bundles.ts`)

```ts
// bundles.ts — composition is data, mirroring dsh's bundle idea
export const baseBundle = [paths, settings, credentials, aiPlugin, loopPlugin,
  sessionsPlugin, permissionsPlugin, coreToolsPlugin, askPlugin, commandsPlugin,
  compactionPlugin, extensionsPlugin, cronPlugin, mcpPlugin, skillsPlugin, agentsPlugin];
export const desktopBundle = [...baseBundle, serverPlugin, wsBridgePlugin, notificationsPlugin];
```

`main.ts`: create root `Context`; `for (const p of desktopBundle) ctx.plugin(p)`; `Deno.serve` (auto-binds to the webview under `deno desktop`; under `--server` flag, listen on `127.0.0.1:0`, print URL, `open` browser). Then `new Deno.BrowserWindow({ title: "Cobble", width: 1200, height: 800, minWidth: 800, minHeight: 560 })` when running under `deno desktop` (feature-detect `Deno.BrowserWindow`). Static files: serve `static/app.js`, `index.html`, fonts from embedded assets. `deno.json` `desktop` block: app name, identifier `dev.cobble.app`, icons, autoUpdate manifest URL placeholder.

### 11.2 Protocol (`src/server/protocol.ts`) — single source of truth, imported by UI

REST (JSON, `/api/*`): `GET sessions`, `GET sessions/:id/records`, `POST sessions` `{profile?, cwd?}`, `DELETE sessions/:id`, `GET agents`, `GET skills`, `GET models`, `GET commands` (specs for popup), `GET settings`, `PUT settings`, `GET mcp/status`, `GET cron/jobs`, `GET extensions`, `GET plugins` (fiber tree for inspector).

WebSocket `/ws` — every frame `{ id: string, ...payload }`:

```ts
type ClientMsg =
  | { type: "prompt"; sessionId: string; parts: ContentPart[] }     // parts incl. images/pasted text (§12.4)
  | { type: "steer"; sessionId: string; parts: ContentPart[] }      // mid-turn injection
  | { type: "abort"; sessionId: string }
  | { type: "command"; sessionId: string; input: string }           // raw "/skill add foo"
  | { type: "ask-answer"; askId: string; answer: AskAnswer }
  | { type: "permission-answer"; permId: string; decision: "allow-once"|"allow-always"|"deny" }
  | { type: "subscribe"; sessionId: string };                       // replays records then live events
type ServerMsg =
  | { type: "record"; sessionId: string; record: SessionRecord }    // durable plane (UI's main feed)
  | { type: "delta"; sessionId: string; blockId: string;
      kind: "text" | "reasoning" | "tool-args"; delta: string }     // ephemeral streaming plane
  | { type: "block-start"; sessionId: string; blockId: string; kind: string; meta?: unknown }
  | { type: "block-end"; sessionId: string; blockId: string }
  | { type: "turn-state"; sessionId: string; state: "running" | "idle"; stepIndex?: number }
  | { type: "ask"; askId: string; sessionId: string; request: AskRequest }
  | { type: "permission"; permId: string; sessionId: string; toolName: string; summary: string }
  | { type: "tool-progress"; sessionId: string; toolCallId: string; text?: string }
  | { type: "cost"; sessionId: string; usage: Usage; cost: Cost; contextRatio: number }
  | { type: "notify"; level: "info" | "error"; text: string }
  | { type: "command-outcome"; sessionId: string; outcome: CommandOutcome }
  | { type: "error"; message: string; code: string };
```

The UI renders from **records** (durable) and paints streaming text via **delta** frames into a pending bubble that is replaced by its record when it arrives — reconnection therefore never loses state (resubscribe → replay records → done). `wsBridgePlugin` owns AgentHandles per session, translates LoopEvents → frames, and routes answers to Ask/Permission services.

### 11.3 UI skeleton (`ui/`)

React mounts `App`: left sidebar (sessions + profile switcher + settings gear), main column (thread, composer), right rail hidden by default. zustand store: `sessions`, `activeSessionId`, `recordsBySession`, `pendingBlocks`, `turnState`, `costBySession`, `wsStatus`. `lib/ws.ts`: auto-reconnect with backoff, resubscribe on reconnect, queue outbound while disconnected.

**Done when:** `deno task dev` opens the window; typing a message streams a MockProvider (or real, if key configured) reply token-by-token; abort button stops it; kill/restart the app and the conversation is fully restored from JSONL.
---

## 12. Milestone 9 — Chat UI: full interaction surface

### 12.1 Design system (`ui/theme/tokens.css`) — write exactly, then use only tokens

Linear-like "cool precise". CSS custom properties on `:root` (light) and `[data-theme="dark"]`;
`data-theme` follows settings (`system` = `prefers-color-scheme`).

```css
:root {
  --bg: #FAFAFB;
  --surface: #FFFFFF;
  --surface-2: #F4F4F6;
  --border: #E4E4E8;
  --border-strong: #D4D4DA;
  --text: #1A1A21;
  --text-2: #6B6B76;
  --text-3: #9A9AA3;
  --accent: #5E6AD2;
  --accent-soft: #EEEFFB;
  --danger: #D5484C;
  --ok: #2F9E62;
  --warn: #C7891B;
  --font: "Inter", system-ui, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, monospace;
  --fs-0: 11px;
  --fs-1: 12px;
  --fs-2: 13px;
  --fs-3: 15px;
  --fs-4: 18px;
  --sp-1: 4px;
  --sp-2: 8px;
  --sp-3: 12px;
  --sp-4: 16px;
  --sp-5: 24px;
  --sp-6: 32px;
  --r-1: 4px;
  --r-2: 6px;
  --r-3: 10px;
  --shadow-1: 0 1px 2px rgb(0 0 0 / .05);
  --shadow-2: 0 4px 16px rgb(0 0 0 / .10);
  --ease: 120ms cubic-bezier(.2,.6,.2,1);
}
[data-theme="dark"] {
  --bg: #101012;
  --surface: #17171A;
  --surface-2: #1E1E22;
  --border: #26262B;
  --border-strong: #333339;
  --text: #EDEDEF;
  --text-2: #9A9AA3;
  --text-3: #62626B;
  --accent: #6E79E0;
  --accent-soft: #23244038;
  --shadow-1: 0 1px 2px rgb(0 0 0 / .4);
  --shadow-2: 0 4px 16px rgb(0 0 0 / .5);
}
```

Rules: base type 13px/1.5; 1px borders everywhere, shadows only on overlays; radius `--r-2` default;
all interactive elements have `:focus-visible` rings (`2px solid --accent`, offset 1); transitions
≤120ms opacity/transform only; **captions are labels, not sentences** — "Saved", "3 tools", "Context
42%", never "Your session has been saved!" and never addressing the user. Bundle Inter (400/500/600)
and JetBrains Mono (400/500) as woff2 `@font-face` — no network fonts. Icons: `npm:lucide-react`,
16px, `stroke-width: 1.75`.

### 12.2 Thread rendering (`ui/components/thread/`)

- `Thread.tsx`: scroll container, auto-stick to bottom while streaming unless user scrolled up (show
  "↓ Latest" pill); day dividers; virtualize only if >300 records (simple windowing, no dep).
- `UserBubble`: right-aligned soft card (`--surface-2`), renders text + attachment chips (§12.4).
- `AssistantBlock`: plain on background (no bubble), markdown via react-markdown + remark-gfm +
  rehype-highlight (highlight.js theme mapped to tokens); code blocks get header bar (language +
  copy button); streaming caret `▍` while pending.
- `ReasoningBlock`: collapsed row "Reasoning ▸" (`--text-3`, italic preview of first line); expands
  to full text; auto-collapses when the following text block starts.
- `ToolCard` — **collapsed by default**: one row
  `[status-icon] [label] [summarize(args)] [duration]`; status: spinner (running, with live
  `tool-progress` text inline), ✓ muted (ok), ✕ `--danger` (error — errors render **expanded** by
  default). Expand → args (pretty JSON, mono, `--fs-1`) + result (text, or `detail` renderers:
  unified diff viewer for edit, image preview). Group parallel calls of one step under a subtle "N
  tools" header row. Chevron + click-row to toggle; `⌘E` toggles all in view.
- `AskCard` (from `ask` frame): question text, header chip, radio/checkbox list with option
  descriptions, "Other…" reveals a text input, Confirm button; after answer (or on `ask-answer`
  record) renders frozen with chosen values highlighted; thread input stays enabled (typing instead
  = implicit "Other" answer via steer is **not** v1 — the card is the only answer path).
- `PermissionCard` (from `permission` frame): icon, plain-language summary ("Run `git push`", "Edit
  ~/notes/plan.md"), monospace detail expandable, three buttons: **Allow once** (default focus,
  Enter), **Always allow** (with generalized-rule caption, e.g. "always: git *"), **Deny** (Esc).
  Renders inline in the thread, blocks nothing else in the UI.
- `SummaryDivider` for `summary` records: hairline + "Compacted · N msgs → summary" with
  expand-to-read.
- `CommandNote` for command `{kind:"message"}` outcomes: dim mono line prefixed `›`.

### 12.3 Composer (`ui/components/composer/`)

- Auto-growing textarea (max 40vh); Enter = send, Shift+Enter = newline; while a turn is running,
  Enter **steers** (placeholder switches to "Steer…", frame `{type:"steer"}`) — matching the
  mid-turn injection semantics of §6.2; `Esc` = abort (with 150ms hold-flash on the stop button to
  prevent accidents).
- Stop button replaces send button while running.
- **Slash popup**: typing `/` at position 0 opens `CommandPopup` anchored above the composer:
  fuzzy-filtered list (name, description, argument-hint), keyboard nav (↑↓, Tab/Enter to accept),
  **subcommand drill-down**: accepting `/skill` shows its subcommands as a second-level list with
  breadcrumb `skill ›`; args completion via `GET /api/commands` + `complete` round-trip (debounced
  REST call `POST /api/commands/complete`). `Esc` closes. Non-command `/` text (no match) sends as
  plain message.
- `@` at word start opens a file mention popup (fuzzy over cwd file list) inserting a path chip —
  the path is sent as text; the model reads it with the `read` tool.

### 12.4 Attachments: images & large pastes (required v1)

- **Drag & drop / file-pick / paste of images** (png, jpeg, gif, webp; ≤10MB each, ≤10 per message):
  dropping anywhere on the thread or composer attaches; each shows as a chip in the composer —
  thumbnail + `[Image N]`, with ✕ to remove.
- **Large text paste**: if a paste is >2000 chars or >15 lines, do not inline it; attach as a chip
  `[Pasted text #N +225 lines]` (N = per-session counter; expandable preview popover; ✕ to remove).
  Small pastes insert normally.
- On send, the composer text keeps the placeholder labels inline where the chips were referenced (or
  appends them), and `parts` is assembled as:
  `[{type:"text", text: "<typed text incl. [Image 1]/[Pasted text #3] labels>"}, {type:"image", …} per image, {type:"text", text:"[Pasted text #3 +225 lines]\n<full pasted content>"} per paste]`
  — so the model receives the real bytes/content adjacent to the labels it sees in the prose.
- The `user` record stores the full parts plus the `attachments` metadata array (§7.2), and
  `UserBubble` renders chips (image thumbnails open a lightbox; paste chips expand inline) instead
  of the raw blobs.
- Providers already accept image parts (M2); no changes needed below the app layer.

### 12.5 Sidebar & app chrome

- Session list: title, profile badge (icon+color), relative time, cost; hover reveals ⋯ menu
  (rename, delete, branch from here); search filter box; "New session" button (`⌘N`) with profile
  picker dropdown and an optional "Folder…" picker (native dialog; default `~/Cobble`, remembered
  per profile).
- Profile switcher in the sidebar header: current profile chip; click → menu of profiles (icon,
  name, description) + "Manage agents…".
- Status footer: model name (click → model picker per session), context gauge (thin bar, % from
  `cost` frames; turns `--warn` >70%, `--danger` >90%; click → run `/compact`), session cost
  `$0.0123`, WS/OTel status dot.
- Keyboard map (implement with a tiny registry, shown via `⌘/`): `⌘N` new, `⌘K` command palette
  (same component as slash popup, global), `⌘,` settings, `⌘1..9` recent sessions, `Esc` abort, `⌘E`
  toggle tool cards, `⌘/` shortcuts help.

**Done when:** full conversation lifecycle works in the window with a real provider: streamed
markdown, reasoning fold, collapsed tool cards with live progress, ask card answered by mouse only,
permission card allow/deny, image drag-drop reaching Anthropic as real image input, paste chip >15
lines, steer mid-turn, abort, compaction divider, slash popup with subcommand drill-down — all
matching the token sheet with zero hard-coded colors.

---

## 13. Milestone 10 — Management surfaces & desktop niceties

### 13.1 Settings window (`ui/components/settings/`, opened by `⌘,` or gear; `{kind:"ui"}` outcomes route here)

Tabbed panel (overlay, `--shadow-2`): **Providers** (per provider: key field (masked, stored via
credentials endpoint `PUT /api/credentials/:provider` — never returned back, only `set: true`),
baseUrl override, compat endpoints table add/remove, "Test" button = 1-token completion with result
chip); **Models** (catalog table, default model per profile); **Permissions** (mode radio + rules
table add/remove); **Appearance** (theme, font size); **Advanced** (COBBLE_HOME path display,
telemetry toggle, compaction knobs).

### 13.2 Agents manager — primary surface for creating/editing agent roles

List of profiles (icon, name, description, default badge) + full editor writing `agent.yml` /
`prompt.md`:

- Form fields: name, description, icon picker, color, model picker, reasoning level, permission
  mode.
- **Tools panel**: two groups — "Always available" (the `BASE_TOOLS` set: file operations, ask_user,
  skill; rendered with a lock icon, checkboxes disabled-checked, caption "Built-in · always on") and
  "Optional" (shell, fetch, extension tools, MCP tool globs; checkboxes grouped by source
  [core/extension/MCP server]). Adding/removing writes the `tools:` list.
- **Skills panel**: built-in skills shown locked-checked; user/project skills as checkboxes (writes
  `skills:` globs — the UI writes explicit names, `*` only via an "All skills" toggle).
- **MCP panel**: checkbox per configured server (writes `mcp:`).
- **Rules panel**: profile `extraRules` table (tool, specifier, allow/ask/deny) — this, not tool
  removal, is how a role is restricted; helper presets ("No shell", "Read-only outside session
  folder").
- System prompt (`prompt.md`) in a monospace editor with markdown preview; AGENTS.md toggle.
- "New role" opens the same editor blank (with template defaults); duplicate-from-existing action.
  `/agent new` chat interview remains the alternative path; both produce identical files.
- Validation errors from `agent.yml` shown inline; an invalid profile is listed with a warning badge
  and cannot be selected for new sessions.

### 13.3 Skills, MCP, Extensions, Tasks panels (right rail, toggled from sidebar icons)

- **Skills**: list (name, description, source badge user/project/builtin), view SKILL.md rendered,
  delete user skills, "New skill" opens editor scaffolded from template.
- **MCP**: servers with status dots, tool counts, connect/disconnect, "Add server" form (name + url
  or command), error surface on `failed(reason)`.
- **Extensions**: list with enable toggle, reload, view manifest+code (read-only viewer), remove;
  error badge with message when failed.
- **Tasks (cron)**: table (name, human-readable schedule via cron→text, next run, last status
  linking to its session), enable toggle, run-now, delete; "New task" form (name, natural schedule
  builder: presets daily/weekly/interval + raw cron field, prompt, profile).
- **Plugin inspector** (dev-mode only, behind settings flag): fiber tree from `GET /api/plugins`
  with states and effect labels — the kernel introspection payoff.

### 13.4 Desktop integration

- `notificationsPlugin`: OS notification (webview Notification API; if unavailable under the
  backend, `Deno.BrowserWindow` flash/dock badge) on: cron completion, ask/permission pending while
  window unfocused, turn completion >30s while unfocused.
- Tray (`Deno.Tray`): icon + menu (Open Cobble, New session, pause/resume scheduled tasks, Quit).
  Closing the window hides to tray (setting-controlled, default hide on macOS/Windows, quit on
  Linux).
- App menu (macOS): standard Edit menu (so ⌘C/⌘V work natively), View → theme, Help → docs link.
- Single-instance guard: KV lock (`["app","lock"]` with pid + heartbeat); second instance focuses
  the first via a loopback ping endpoint and exits.

**Done when:** every harness capability added in M4–M7 is operable from the UI without touching
config files; a non-technical user can add an API key, pick "home" profile, ask a question, answer
an AskCard, and schedule a daily task purely by pointing and clicking.

---

## 14. Milestone 11 — Packaging, distribution, updates

1. Icons: generate `.icns`/`.ico`/`.png` from a single 1024px master (add `scripts/make-icons.ts`).
2. `deno.json` `desktop` block finalized: name Cobble, identifier `dev.cobble.app`, version (single
   source: root `deno.json` version field, injected into UI via `/api/meta`), icons, permissions
   baked minimal (`--allow-read/write` under COBBLE_HOME + cwd sessions, `--allow-net`,
   `--allow-env`, `--allow-run` for shell tool + MCP stdio).
3. Build matrix in `release.yml` (tag push): `deno task bundle:ui` then
   `deno desktop … --target <triple> -o` for macos-arm64/x64 (`.dmg`), windows-x64 (`.msi`),
   linux-x64 (`.AppImage`, `.deb`); upload as release assets.
4. macOS signing + notarization: `codesign` with Developer ID cert from CI secrets,
   `notarytool submit` (document the required secrets in `docs/release.md`; unsigned local builds
   keep working). Windows: optional signtool step behind a secret-present guard.
5. Auto-update: host `manifest.json` per channel on GitHub releases (or configurable URL); wire
   `Deno.autoUpdate()` check on boot + every 6h; UI toast "Update ready — Restart" (applies on
   restart). Rollback relies on the built-in binary-diff rollback.
6. `--server` headless mode documented (`docs/architecture.md`): same binary,
   `cobble --server --port 8790` for remote/browser use — this also keeps the e2e-test path honest.
7. Smoke test in CI post-build: launch binary with `--server`, curl `/api/meta`, run one
   MockProvider turn via WS, assert exit 0.

**Done when:** tagging `v0.1.0` produces installable, auto-updating artifacts for all three
platforms, and the macOS build passes Gatekeeper when secrets are configured.

---

## 15. Milestone 12 — Hardening, e2e, docs

1. **E2E suite** (`apps/desktop/test/e2e/`): run app in `--server` mode with MockProvider profile +
   temp COBBLE_HOME; drive with `jsr:@astral/astral` (headless Chromium): scenarios — full chat
   turn, tool card expand, ask card answer, permission allow-always then rerun (no prompt), slash
   popup drill-down executes `/skill list`, image-paste request shape (assert via MockProvider
   capture), abort, session resume after server restart, theme toggle, settings key save.
2. **Failure drills** (unit/integration): provider 401 → error banner with "Open settings" action;
   provider 429 storm → retry then surfaced error; MCP server dies mid-call → isError result +
   reconnect; extension throws in hook → fiber failed, turn continues; KV corruption → rebuild
   indexes from JSONL scan (`scripts/reindex.ts`, also a `/session reindex` command); JSONL torn
   last line (crash mid-write) → tolerate + truncate with warn.
3. **Performance passes:** thread windowing verified at 2k records; delta batching (coalesce WS
   deltas per 16ms frame server-side); JSONL append uses a single opened FileHandle per active
   session; UI bundle ≤ 1.5MB gzipped (check in CI).
4. **Accessibility:** keyboard-complete (tab order, focus rings, popup traps), `aria-live=polite` on
   streaming region, contrast ≥ 4.5:1 verified for both themes (script checking token pairs),
   reduced-motion honors `prefers-reduced-motion`.
5. **Docs:** `README.md` (install, quickstart, screenshot), `docs/architecture.md` (layer diagram,
   seam catalog: every service + event + waterfall with signatures), `docs/extension-api.md`
   (writing an extension, with the fixture extension as tutorial), `docs/skill-format.md`,
   `docs/profile-format.md`. The seam catalog is the contract future work extends against.

**Done when:** e2e green on CI (Linux headless), failure drills pass, docs complete,
`deno task check && deno task test` clean on all platforms.

---

## 16. Cross-cutting requirements (apply to every milestone)

- **Layer discipline** enforced by `check-layers.ts`; PRs (commits) per milestone must not reach
  ahead of their layer.
- **Every new capability = plugin + seam + command + test.** Checklist for any feature: which
  service does it provide/extend, which events does it emit, what happens on its fiber's disposal,
  what's its slash command, what's its permission surface, what does its collapsed UI card show.
- **OTel**: every service method that does I/O gets a span; span names `cobble.<service>.<op>`. No
  telemetry leaves the machine unless `OTEL_DENO=1` and an endpoint are set by the user;
  `settings.telemetry.enabled` additionally gates in-app emission.
- **Copy tone** (UI + built-in prompts): succinct, label-like, no exclamation points, no second
  person in captions. Errors state fact + action: "Anthropic key rejected · Open settings".
- **No hidden state:** anything influencing a model request must be a record, a setting, a profile
  field, or a visible plugin — auditable via the plugin inspector + session JSONL.

## 17. Post-v1 roadmap (explicitly out of scope now; seams already provided)

Subagents (loop spawning scoped child loops); worker-process isolation for extensions; OS keychain
credential backend; voice input; session export/share; skill/extension marketplace (import from git
URL); multi-window; mobile/remote client against `--server` mode; RAG/memory service (`ctx.memory`
seam reserved); prompt-cache-aware request planner; per-profile budgets and usage reports.

## 18. Build order recap

M0 scaffold → M1 kernel → M2 ai → M3 loop → M4 core (sessions/tools/permissions) → M5 core
(ask/commands/compaction/extensions/cron/MCP) → M6 skills → M7 agent profiles → M8 app
shell+protocol → M9 chat UI → M10 management UI+desktop → M11 packaging → M12 hardening. Each
milestone ends with its **Done when** demonstrably true and CI green; later milestones never require
rework of earlier public seams — if a seam change is unavoidable, update this plan first, then code.
