/** Profiles, scoping, and the AGENTS.md chain (PLAN.md §10). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join, resolve } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin, Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { AgentHandle, loopPlugin } from "@cobble/loop";
import {
  askPlugin,
  commandsPlugin,
  coreToolsPlugin,
  credentialsPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
} from "@cobble/core";
import { skillsPlugin } from "@cobble/skills";
import {
  Agents,
  agentsPlugin,
  assemblePrompt,
  BASE_TOOLS,
  builtinProfilesDir,
  clearAgentsMdCache,
  discoveryChain,
  environmentBlock,
  loadAgentsMd,
  nameMatches,
  parseProfile,
  renderProfile,
  resolveProfile,
} from "../mod.ts";
import type { Profile } from "../mod.ts";

const MODEL = { provider: "mock", model: "mock-model" };

// ── agent.yml parsing ─────────────────────────────────────────────────────────

const MINIMAL = `name: minimal
model:
  provider: anthropic
  model: claude-sonnet-5
`;

Deno.test("a minimal agent.yml fills in the documented defaults", () => {
  const result = parseProfile(MINIMAL, "minimal");
  assert(result.profile, result.error);
  assertEquals(result.profile.tools, []);
  assertEquals(result.profile.skills, ["*"]);
  assertEquals(result.profile.mcp, ["*"]);
  assertEquals(result.profile.agentsMd, true);
  assertEquals(result.profile.reasoning, "medium");
  assertEquals(result.profile.prompt, "prompt.md");
  assertEquals(result.warnings, []);
});

Deno.test("an unknown key warns rather than failing — forward compatibility", () => {
  const result = parseProfile(`${MINIMAL}futureField: 42\n`, "minimal");
  assert(result.profile);
  assertEquals(result.warnings.length, 1);
  assertStringIncludes(result.warnings[0]!, "futureField");
});

Deno.test("a schema violation is an error, not a warning", () => {
  const bad = parseProfile(`name: Bad Name\nmodel: { provider: a, model: b }\n`);
  assertEquals(bad.profile, undefined);
  assert(bad.error);

  const missingModel = parseProfile(`name: ok\n`);
  assertEquals(missingModel.profile, undefined);
  assertStringIncludes(missingModel.error!, "model");
});

Deno.test("the name must match the directory", () => {
  const result = parseProfile(MINIMAL, "elsewhere");
  assertStringIncludes(result.error!, "must match the directory");
});

Deno.test("renderProfile round-trips through parseProfile", () => {
  const original = parseProfile(MINIMAL, "minimal").profile!;
  const withRules: Profile = {
    ...original,
    tools: ["shell", "mcp__*"],
    extraRules: [{ tool: "shell", action: "deny" }],
    permissionMode: "acceptEdits",
  };
  const round = parseProfile(renderProfile(withRules), "minimal");
  assert(round.profile, round.error);
  assertEquals(round.profile.tools, ["shell", "mcp__*"]);
  assertEquals(round.profile.extraRules, [{ tool: "shell", action: "deny" }]);
  assertEquals(round.profile.permissionMode, "acceptEdits");
});

// ── Scoping ───────────────────────────────────────────────────────────────────

const tool = (name: string) => ({ name }) as never;

const skill = (name: string, source: "builtin" | "user") => ({
  name,
  description: name,
  disableModelInvocation: false,
  userInvocable: true,
  metadata: {},
  source,
  dir: `/x/${name}`,
  path: `/x/${name}/SKILL.md`,
});

Deno.test("name globs match the way the plan's examples expect", () => {
  assertEquals(nameMatches("*", "anything"), true);
  assertEquals(nameMatches("mcp__*", "mcp__linear__create"), true);
  assertEquals(nameMatches("mcp__*", "shell"), false);
  assertEquals(nameMatches("shell", "shell"), true);
  assertEquals(nameMatches("shell", "shellcheck"), false);
});

Deno.test("a profile with tools: [] still resolves the whole locked base set", () => {
  const profile = parseProfile(MINIMAL, "minimal").profile!;
  const resolved = resolveProfile({
    profile,
    promptBody: "x",
    availableTools: [...BASE_TOOLS, "shell", "fetch"].map(tool),
    availableSkills: [],
    availableMcpServers: [],
  });
  for (const base of BASE_TOOLS) {
    assert(resolved.toolNames.includes(base), `${base} must always be present`);
  }
  assertEquals(resolved.toolNames.includes("shell"), false);
  assertEquals(resolved.toolNames.includes("fetch"), false);
});

Deno.test("optional tools are added on top, expanded from globs", () => {
  const profile = { ...parseProfile(MINIMAL, "minimal").profile!, tools: ["shell", "mcp__*"] };
  const resolved = resolveProfile({
    profile,
    promptBody: "x",
    availableTools: [...BASE_TOOLS, "shell", "fetch", "mcp__linear__create", "mcp__files__read"]
      .map(tool),
    availableSkills: [],
    availableMcpServers: [],
  });
  assert(resolved.toolNames.includes("shell"));
  assert(resolved.toolNames.includes("mcp__linear__create"));
  assert(resolved.toolNames.includes("mcp__files__read"));
  assertEquals(resolved.toolNames.includes("fetch"), false);
});

Deno.test("built-in skills are included whatever the globs say", () => {
  const profile = { ...parseProfile(MINIMAL, "minimal").profile!, skills: ["mine-*"] };
  const resolved = resolveProfile({
    profile,
    promptBody: "x",
    availableTools: BASE_TOOLS.map(tool),
    availableSkills: [
      skill("brainstorm", "builtin"),
      skill("mine-one", "user"),
      skill("someone-elses", "user"),
    ],
    availableMcpServers: [],
  });
  assertEquals(resolved.skillNames, ["brainstorm", "mine-one"]);
});

Deno.test("mcp: [] connects nothing; mcp: ['*'] connects everything configured", () => {
  const base = parseProfile(MINIMAL, "minimal").profile!;
  const none = resolveProfile({
    profile: { ...base, mcp: [] },
    promptBody: "x",
    availableTools: [],
    availableSkills: [],
    availableMcpServers: ["linear", "files"],
  });
  assertEquals(none.mcpServers, []);

  const all = resolveProfile({
    profile: base,
    promptBody: "x",
    availableTools: [],
    availableSkills: [],
    availableMcpServers: ["linear", "files"],
  });
  assertEquals(all.mcpServers, ["files", "linear"]);
});

Deno.test("the assembled prompt puts body, environment, then AGENTS.md in order", () => {
  const text = assemblePrompt({
    promptBody: "You are Cobble.",
    environment: environmentBlock({
      cwd: "/home/me/proj",
      profileName: "coding",
      now: new Date("2026-06-01T00:00:00Z"),
      platform: "darwin",
    }),
    agentsMd: "Instructions from /home/me/proj/AGENTS.md:\n\nUse tabs.",
  });
  assertEquals(text.indexOf("You are Cobble.") < text.indexOf("<environment>"), true);
  assertEquals(text.indexOf("<environment>") < text.indexOf("Instructions from"), true);
  assertStringIncludes(text, "Working directory: /home/me/proj");
  assertStringIncludes(text, "Today: 2026-06-01");
  assertStringIncludes(text, "Agent profile: coding");
});

// ── AGENTS.md chain ───────────────────────────────────────────────────────────

Deno.test("the discovery chain runs global first, nearest-to-cwd last", () => {
  // The chain resolves what it is given, so the expectations are resolved too —
  // on Windows these same POSIX paths come back rooted at the current drive.
  const globalDir = resolve("/home/me/.cobble");
  const home = resolve("/home/me");
  const project = resolve("/home/me/proj");
  const sub = resolve("/home/me/proj/sub");

  const chain = discoveryChain(sub, home, globalDir);
  assertEquals(chain[0], globalDir);
  assertEquals(chain.at(-1), sub);
  assertEquals(chain.at(-2), project);
  // Stops at the HOME boundary rather than walking to the root.
  assertEquals(chain.includes(resolve("/")), false);
  assertEquals(chain.includes(resolve("/home")), false);
});

Deno.test("AGENTS.md files concatenate with headers, nearest last", async () => {
  const root = await Deno.makeTempDir({ prefix: "cobble-agentsmd-" });
  try {
    clearAgentsMdCache();
    const home = join(root, "home");
    const globalDir = join(home, ".cobble");
    const project = join(home, "proj");
    const sub = join(project, "sub");
    for (const dir of [globalDir, sub]) await Deno.mkdir(dir, { recursive: true });

    await Deno.writeTextFile(join(globalDir, "AGENTS.md"), "Global rule.");
    await Deno.writeTextFile(join(project, "AGENTS.md"), "Project rule.");
    await Deno.writeTextFile(join(sub, "AGENTS.md"), "Nearest rule.");

    const result = await loadAgentsMd({ cwd: sub, home, globalDir, now: 1 });
    assertEquals(result.files.length, 3);
    assertEquals(result.truncated, false);

    const positions = ["Global rule.", "Project rule.", "Nearest rule."]
      .map((needle) => result.text.indexOf(needle));
    assertEquals(positions[0]! < positions[1]!, true, "global comes before project");
    assertEquals(positions[1]! < positions[2]!, true, "project comes before nearest");
    assertStringIncludes(result.text, `Instructions from ${join(sub, "AGENTS.md")}:`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("over the cap, the most general files are dropped first", async () => {
  const root = await Deno.makeTempDir({ prefix: "cobble-agentsmd-cap-" });
  try {
    clearAgentsMdCache();
    const home = join(root, "home");
    const globalDir = join(home, ".cobble");
    const project = join(home, "proj");
    for (const dir of [globalDir, project]) await Deno.mkdir(dir, { recursive: true });

    await Deno.writeTextFile(join(globalDir, "AGENTS.md"), `GLOBAL ${"g".repeat(500)}`);
    await Deno.writeTextFile(join(project, "AGENTS.md"), `NEAREST ${"n".repeat(500)}`);

    const result = await loadAgentsMd({ cwd: project, home, globalDir, cap: 700, now: 2 });
    assertEquals(result.truncated, true);
    assertStringIncludes(result.text, "NEAREST");
    assertEquals(result.text.includes("GLOBAL"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("no AGENTS.md anywhere yields an empty block, not an error", async () => {
  clearAgentsMdCache();
  const result = await loadAgentsMd({
    cwd: "/nope/deep/dir",
    home: "/nope",
    globalDir: "/nope/.cobble",
    now: 3,
  });
  assertEquals(result, { text: "", files: [], truncated: false });
});

// ── Loader ────────────────────────────────────────────────────────────────────

Deno.test("built-ins install on first boot and load with their prompts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-agents-" });
  try {
    const agents = new Agents({ dir: join(dir, "agents"), builtinDir: builtinProfilesDir() });
    const installed = await agents.installBuiltins();
    assertEquals(installed.sort(), ["coding", "general", "home", "office", "research"]);

    await agents.scan();
    assertEquals(agents.invalid(), []);
    assertEquals(
      agents.list().map((p) => p.name),
      ["coding", "general", "home", "office", "research"],
    );

    for (const profile of agents.list()) {
      assert(profile.builtin, `${profile.name} should be marked built-in`);
      assert(profile.promptBody.length > 200, `${profile.name} needs a real prompt`);
      assertEquals(profile.warnings, []);
    }

    // A second install never overwrites the user's edits.
    await Deno.writeTextFile(join(dir, "agents", "home", "prompt.md"), "Edited by hand.");
    assertEquals(await agents.installBuiltins(), []);
    await agents.scan();
    assertEquals(agents.get("home")?.promptBody, "Edited by hand.");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an invalid profile is listed as invalid without hiding the others", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-agents-bad-" });
  try {
    const agentsDir = join(dir, "agents");
    await Deno.mkdir(join(agentsDir, "broken"), { recursive: true });
    await Deno.writeTextFile(join(agentsDir, "broken", "agent.yml"), "name: broken\n");

    const agents = new Agents({ dir: agentsDir, builtinDir: builtinProfilesDir() });
    await agents.installBuiltins();
    await agents.scan();

    assertEquals(agents.get("broken"), undefined);
    assertEquals(agents.invalid().map((p) => p.name), ["broken"]);
    assertStringIncludes(agents.invalid()[0]!.error, "model");
    assertEquals(agents.list().length, 5, "the valid profiles still load");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a missing prompt file warns instead of failing the profile", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-agents-noprompt-" });
  try {
    const agentsDir = join(dir, "agents");
    await Deno.mkdir(join(agentsDir, "bare"), { recursive: true });
    await Deno.writeTextFile(
      join(agentsDir, "bare", "agent.yml"),
      "name: bare\nmodel: { provider: mock, model: mock-model }\n",
    );

    const agents = new Agents({ dir: agentsDir, builtinDir: "/nope" });
    await agents.scan();
    const info = agents.get("bare");
    assert(info);
    assertEquals(info.builtin, false);
    assertEquals(info.warnings.length, 1);
    assertStringIncludes(info.warnings[0]!, "prompt.md");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an inline prompt is used verbatim", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-agents-inline-" });
  try {
    const agentsDir = join(dir, "agents");
    await Deno.mkdir(join(agentsDir, "inline"), { recursive: true });
    await Deno.writeTextFile(
      join(agentsDir, "inline", "agent.yml"),
      "name: inline\nmodel: { provider: mock, model: mock-model }\nprompt: You are terse.\n",
    );
    const agents = new Agents({ dir: agentsDir, builtinDir: "/nope" });
    await agents.scan();
    assertEquals(agents.get("inline")?.promptBody, "You are terse.");
    assertEquals(agents.get("inline")?.warnings, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ── Plugin: end-to-end scoping ────────────────────────────────────────────────

interface Harness {
  ctx: Context;
  provider: MockProvider;
  home: string;
  cleanup: () => Promise<void>;
}

async function harness(steps: ScriptedStep[]): Promise<Harness> {
  const home = await Deno.makeTempDir({ prefix: "cobble-agent-plugin-" });
  const ctx = Context.create();
  const provider = new MockProvider(steps);

  ctx.plugin(pathsPlugin, { home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(coreToolsPlugin);
  ctx.plugin(askPlugin);
  ctx.plugin(commandsPlugin);
  ctx.plugin(skillsPlugin, { watch: false });
  ctx.plugin(agentsPlugin, { watch: false });
  await ctx.settle();

  ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
  clearAgentsMdCache();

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

/** Run one turn under a profile and return the request the provider received. */
async function turnUnder(h: Harness, profile: string, cwd: string) {
  const session = await h.ctx.sessions.create({ profile, model: MODEL, cwd });
  h.ctx.agents.bind(session.id, profile);

  const resolved = h.ctx.agents.resolve(profile)!;
  const agent = new AgentHandle(h.ctx, {
    model: MODEL,
    systemPrompt: resolved.promptBody,
    tools: h.ctx.tools.list(),
    cwd,
    sessionId: session.id,
    ask: (req) => h.ctx.ask.ask(session.id, req),
  });

  for await (const _ of agent.prompt([{ type: "text", text: "hello" }]));
  return { sessionId: session.id, request: h.provider.requests.at(-1)! };
}

Deno.test("the same prompt under coding and home resolves different tool sets", async () => {
  const h = await harness([
    { parts: [{ kind: "text", text: "ok" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const cwd = join(h.home, "work");
    await Deno.mkdir(cwd, { recursive: true });

    const coding = await turnUnder(h, "coding", cwd);
    const codingTools = (coding.request.tools ?? []).map((t) => t.name);

    const home = await turnUnder(h, "home", cwd);
    const homeTools = (home.request.tools ?? []).map((t) => t.name);

    // The base set is present in both — that is the locked guarantee (§10.2).
    for (const base of BASE_TOOLS) {
      assert(codingTools.includes(base), `coding is missing ${base}`);
      assert(homeTools.includes(base), `home is missing ${base}`);
    }

    // coding adds shell; home does not.
    assert(codingTools.includes("shell"), "coding should have shell");
    assertEquals(homeTools.includes("shell"), false, "home should not have shell");
    assert(homeTools.includes("fetch"), "home has fetch");
  } finally {
    await h.cleanup();
  }
});

Deno.test("research denies shell by rule while read still works", async () => {
  const h = await harness([
    {
      parts: [
        { kind: "tool-call", toolName: "read", args: { path: "notes.md" }, toolCallId: "r1" },
        { kind: "tool-call", toolName: "shell", args: { command: "ls" }, toolCallId: "s1" },
      ],
    },
    { parts: [{ kind: "text", text: "done" }] },
  ]);
  try {
    const cwd = join(h.home, "work");
    await Deno.mkdir(cwd, { recursive: true });
    await Deno.writeTextFile(join(cwd, "notes.md"), "some notes");

    const session = await h.ctx.sessions.create({ profile: "research", model: MODEL, cwd });
    h.ctx.agents.bind(session.id, "research");
    h.ctx.permissions.setAutoAnswer(() => "allow-once");

    const agent = new AgentHandle(h.ctx, {
      model: MODEL,
      systemPrompt: "x",
      // Deliberately hand it *every* tool: the profile restricts by rule, not
      // by withholding the tool (§10.2).
      tools: h.ctx.tools.list(),
      cwd,
      sessionId: session.id,
      ask: (req) => h.ctx.ask.ask(session.id, req),
    });

    const results = new Map<string, { isError?: boolean; text: string }>();
    for await (const event of agent.prompt([{ type: "text", text: "read and list" }])) {
      if (event.type === "tool-end") {
        results.set(event.toolCallId, {
          isError: event.result.isError,
          text: event.result.content.map((c) => c.type === "text" ? c.text : "").join(""),
        });
      }
    }

    assertEquals(results.get("r1")?.isError, undefined, "read must still work");
    assertStringIncludes(results.get("r1")!.text, "some notes");

    assertEquals(results.get("s1")?.isError, true, "shell must be denied by rule");
    assertStringIncludes(results.get("s1")!.text, "Blocked by a permission rule");
  } finally {
    await h.cleanup();
  }
});

Deno.test("an AGENTS.md in the cwd visibly changes the assembled system prompt", async () => {
  const h = await harness([
    { parts: [{ kind: "text", text: "ok" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const cwd = join(h.home, "work");
    await Deno.mkdir(cwd, { recursive: true });

    const before = await turnUnder(h, "coding", cwd);
    const beforeText = systemTextOf(before.request);
    assertEquals(beforeText.includes("Instructions from"), false);

    await Deno.writeTextFile(
      join(cwd, "AGENTS.md"),
      "Always run `deno task test` before saying done.",
    );
    clearAgentsMdCache();

    const after = await turnUnder(h, "coding", cwd);
    const afterText = systemTextOf(after.request);
    assertStringIncludes(afterText, "Instructions from");
    assertStringIncludes(afterText, "deno task test");

    // And the load is recorded, once, for audit (§10.3).
    const records = await h.ctx.sessions.read(after.sessionId);
    const info = records.filter((r) => r.type === "info");
    assertEquals(info.length, 1);
    assertStringIncludes((info[0] as { text: string }).text, "AGENTS.md");
  } finally {
    await h.cleanup();
  }
});

Deno.test("agentsMd: false skips the chain entirely", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const cwd = join(h.home, "work");
    await Deno.mkdir(cwd, { recursive: true });
    await Deno.writeTextFile(join(cwd, "AGENTS.md"), "Should not appear.");
    clearAgentsMdCache();

    // `home` sets agentsMd: false.
    const { request } = await turnUnder(h, "home", cwd);
    assertEquals(systemTextOf(request).includes("Should not appear."), false);
  } finally {
    await h.cleanup();
  }
});

Deno.test("editing prompt.md applies to the next step without a restart", async () => {
  const h = await harness([
    { parts: [{ kind: "text", text: "ok" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const cwd = join(h.home, "work");
    await Deno.mkdir(cwd, { recursive: true });

    const before = await turnUnder(h, "office", cwd);
    assertStringIncludes(systemTextOf(before.request), "office mode");

    await Deno.writeTextFile(
      join(h.home, "agents", "office", "prompt.md"),
      "You are the rewritten office assistant.",
    );
    await h.ctx.agents.scan();

    const after = await turnUnder(h, "office", cwd);
    assertStringIncludes(systemTextOf(after.request), "rewritten office assistant");
  } finally {
    await h.cleanup();
  }
});

Deno.test("/agent list, show, use, new, and remove work end to end", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const listed = await h.ctx.commands.execute("/agent list", "s1");
    assert(listed.kind === "message");
    for (const name of ["general", "coding", "research", "office", "home"]) {
      assertStringIncludes(listed.text, name);
    }

    const shown = await h.ctx.commands.execute("/agent show research", "s1");
    assert(shown.kind === "message");
    assertStringIncludes(shown.text, "Always available:");
    assertStringIncludes(shown.text, "deny shell");

    const used = await h.ctx.commands.execute("/agent use coding", "s1");
    assert(used.kind === "message");
    assertEquals(h.ctx.settings.get().defaultProfile, "coding");

    const created = await h.ctx.commands.execute("/agent new tinkerer", "s1");
    assert(created.kind === "message");
    assert(h.ctx.agents.get("tinkerer"), "the new profile should load");

    const removed = await h.ctx.commands.execute("/agent remove tinkerer", "s1");
    assert(removed.kind === "message");
    assertEquals(h.ctx.agents.get("tinkerer"), undefined);
  } finally {
    await h.cleanup();
  }
});

function systemTextOf(request: { messages: Array<{ role: string; content: unknown[] }> }): string {
  const system = request.messages[0];
  if (!system || system.role !== "system") return "";
  return (system.content as Array<{ type: string; text?: string }>)
    .map((p) => p.type === "text" ? p.text ?? "" : "")
    .join("");
}
