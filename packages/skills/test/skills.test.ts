/** Skill format, loading, invocation, and authoring (PLAN.md §9). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin, Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { AgentHandle, loopPlugin } from "@cobble/loop";
import type { ToolContext, ToolResult } from "@cobble/loop";
import {
  askPlugin,
  commandsPlugin,
  coreToolsPlugin,
  createRecorder,
  credentialsPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
} from "@cobble/core";
import {
  availableSkillsBlock,
  builtinSkillsDir,
  parseSkill,
  renderSkill,
  Skills,
  skillsPlugin,
} from "../mod.ts";

const MODEL = { provider: "mock", model: "mock-model" };

const VALID = `---
name: tidy
description: Tidy a directory by grouping files
argument-hint: "[path]"
allowed-tools: [read, ls]
---

# Tidy

Do the thing.
`;

// ── Format ────────────────────────────────────────────────────────────────────

Deno.test("a valid SKILL.md parses into meta and body", () => {
  const result = parseSkill(VALID, "tidy");
  assert("skill" in result);
  assertEquals(result.skill.meta.name, "tidy");
  assertEquals(result.skill.meta.description, "Tidy a directory by grouping files");
  assertEquals(result.skill.meta.argumentHint, "[path]");
  assertEquals(result.skill.meta.allowedTools, ["read", "ls"]);
  assertEquals(result.skill.meta.userInvocable, true);
  assertEquals(result.skill.meta.disableModelInvocation, false);
  assertStringIncludes(result.skill.body, "# Tidy");
});

Deno.test("frontmatter problems are reported, not thrown", () => {
  const cases: Array<[string, string]> = [
    ["no frontmatter at all", "must start with YAML frontmatter"],
    ["---\nname: Bad Name\ndescription: x\n---\n\nbody\n", "lowercase letters"],
    ["---\nname: ok\n---\n\nbody\n", "description"],
    ["---\nname: ok\ndescription: x\n---\n", "no instructions"],
  ];
  for (const [text, expected] of cases) {
    const result = parseSkill(text);
    assert("problem" in result, `expected a problem for: ${text.slice(0, 30)}`);
    assertStringIncludes(result.problem, expected);
  }
});

Deno.test("the frontmatter name must match the directory", () => {
  const result = parseSkill(VALID, "different");
  assert("problem" in result);
  assertStringIncludes(result.problem, "must match the directory");
});

Deno.test("renderSkill round-trips through parseSkill", () => {
  const text = renderSkill({
    name: "round-trip",
    description: 'Quotes: "tricky", commas, and: colons',
    instructions: "# Heading\n\nBody.",
    argumentHint: "[x]",
    allowedTools: ["read"],
  });
  const result = parseSkill(text, "round-trip");
  assert("skill" in result, "problem" in result ? result.problem : "");
  assertEquals(result.skill.meta.description, 'Quotes: "tricky", commas, and: colons');
  assertEquals(result.skill.meta.allowedTools, ["read"]);
});

// ── Loader ────────────────────────────────────────────────────────────────────

interface Dirs {
  root: string;
  builtin: string;
  user: string;
  project: string;
  cleanup: () => Promise<void>;
}

async function dirs(): Promise<Dirs> {
  const root = await Deno.makeTempDir({ prefix: "cobble-skills-" });
  const paths = {
    root,
    builtin: join(root, "builtin"),
    user: join(root, "user"),
    project: join(root, "project"),
    cleanup: () => Deno.remove(root, { recursive: true }),
  };
  for (const dir of [paths.builtin, paths.user, paths.project]) {
    await Deno.mkdir(dir, { recursive: true });
  }
  return paths;
}

async function writeSkill(dir: string, name: string, description: string): Promise<void> {
  const target = join(dir, name);
  await Deno.mkdir(target, { recursive: true });
  await Deno.writeTextFile(
    join(target, "SKILL.md"),
    renderSkill({ name, description, instructions: `# ${name}\n\nFrom ${dir}.` }),
  );
}

Deno.test("later sources shadow earlier ones by name", async () => {
  const d = await dirs();
  try {
    await writeSkill(d.builtin, "shared", "the built-in one");
    await writeSkill(d.user, "shared", "the user one");
    await writeSkill(d.project, "shared", "the project one");
    await writeSkill(d.builtin, "only-builtin", "unique");

    const skills = new Skills({ builtin: d.builtin, user: d.user, project: d.project });
    await skills.scan();

    assertEquals(skills.get("shared")?.description, "the project one");
    assertEquals(skills.get("shared")?.source, "project");
    assertEquals(skills.get("only-builtin")?.source, "builtin");
    assertEquals(skills.list().map((s) => s.name), ["only-builtin", "shared"]);
  } finally {
    await d.cleanup();
  }
});

Deno.test("an invalid skill is listed as a problem and does not break the rest", async () => {
  const d = await dirs();
  try {
    await writeSkill(d.user, "good", "fine");
    await Deno.mkdir(join(d.user, "bad"), { recursive: true });
    await Deno.writeTextFile(join(d.user, "bad", "SKILL.md"), "no frontmatter here");

    const skills = new Skills({ builtin: d.builtin, user: d.user });
    await skills.scan();

    assertEquals(skills.list().map((s) => s.name), ["good"]);
    assertEquals(skills.problems().length, 1);
    assertStringIncludes(skills.problems()[0]!.message, "frontmatter");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a missing directory is not an error", async () => {
  const skills = new Skills({ builtin: "/nope/builtin", user: "/nope/user" });
  assertEquals(await skills.scan(), []);
  assertEquals(skills.problems(), []);
});

Deno.test("create writes SKILL.md and supporting files, then reloads", async () => {
  const d = await dirs();
  try {
    const skills = new Skills({ builtin: d.builtin, user: d.user });
    await skills.scan();

    const meta = await skills.create({
      name: "with-files",
      description: "Has references",
      instructions: "# With files\n\nSee references/checklist.md.",
      files: [{ path: "references/checklist.md", content: "- one\n- two\n" }],
    });

    assertEquals(meta.source, "user");
    assertEquals(
      await Deno.readTextFile(join(d.user, "with-files", "references", "checklist.md")),
      "- one\n- two\n",
    );
    assertStringIncludes(skills.readBody("with-files") ?? "", "See references/checklist.md.");
  } finally {
    await d.cleanup();
  }
});

Deno.test("a supporting file cannot escape the skill directory", async () => {
  const d = await dirs();
  try {
    const skills = new Skills({ builtin: d.builtin, user: d.user });
    let threw = false;
    try {
      await skills.create({
        name: "escapee",
        description: "x",
        instructions: "x",
        files: [{ path: "../../outside.md", content: "nope" }],
      });
    } catch (error) {
      threw = true;
      assertStringIncludes(String(error), "must stay inside");
    }
    assert(threw);
  } finally {
    await d.cleanup();
  }
});

Deno.test("built-in skills cannot be edited or removed", async () => {
  const d = await dirs();
  try {
    await writeSkill(d.builtin, "locked", "built in");
    const skills = new Skills({ builtin: d.builtin, user: d.user });
    await skills.scan();

    for (
      const action of [
        () => skills.update("locked", { description: "nope" }),
        () => skills.remove("locked"),
      ]
    ) {
      let threw = false;
      try {
        await action();
      } catch (error) {
        threw = true;
        assertStringIncludes(String(error), "built-in");
      }
      assert(threw);
    }
  } finally {
    await d.cleanup();
  }
});

// ── Discovery block ───────────────────────────────────────────────────────────

Deno.test("the available-skills block lists only model-invocable skills", () => {
  const block = availableSkillsBlock([
    {
      name: "visible",
      description: "Model can use this",
      disableModelInvocation: false,
      userInvocable: true,
      metadata: {},
      source: "user",
      dir: "/x",
      path: "/x/SKILL.md",
    },
    {
      name: "hidden",
      description: "Only the person can start this",
      disableModelInvocation: true,
      userInvocable: true,
      metadata: {},
      source: "user",
      dir: "/y",
      path: "/y/SKILL.md",
    },
  ]);
  assertStringIncludes(block, "visible — Model can use this");
  assertEquals(block.includes("hidden"), false);
  assertStringIncludes(block, "<available-skills>");
});

Deno.test("an empty skill set produces no block at all", () => {
  assertEquals(availableSkillsBlock([]), "");
});

// ── The shipped skills ────────────────────────────────────────────────────────

Deno.test("the two built-in skills load and are well-formed", async () => {
  const skills = new Skills({ builtin: builtinSkillsDir(), user: "/nope" });
  await skills.scan();
  assertEquals(skills.problems(), []);
  assertEquals(skills.list().map((s) => s.name), ["brainstorm", "summarize-file"]);
  assertEquals(skills.get("summarize-file")?.allowedTools, ["read", "ls", "glob", "grep"]);
  assertStringIncludes(skills.readBody("brainstorm") ?? "", "Diverge");
});

// ── Plugin: invocation end to end ─────────────────────────────────────────────

interface Harness {
  ctx: Context;
  provider: MockProvider;
  home: string;
  sessionId: string;
  cleanup: () => Promise<void>;
}

async function harness(steps: ScriptedStep[]): Promise<Harness> {
  const home = await Deno.makeTempDir({ prefix: "cobble-skills-plugin-" });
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
  await ctx.settle();

  ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
  const session = await ctx.sessions.create({
    profile: "general",
    model: MODEL,
    cwd: join(home, "work"),
  });

  return {
    ctx,
    provider,
    home,
    sessionId: session.id,
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    },
  };
}

function agentFor(h: Harness): AgentHandle {
  return new AgentHandle(h.ctx, {
    model: MODEL,
    systemPrompt: "You are Cobble.",
    tools: h.ctx.tools.list(),
    cwd: join(h.home, "work"),
    sessionId: h.sessionId,
    ask: (req) => h.ctx.ask.ask(h.sessionId, req),
  });
}

Deno.test("the system prompt carries the available-skills block on every step", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const agent = agentFor(h);
    for await (const _ of agent.prompt([{ type: "text", text: "hi" }]));

    const system = h.provider.requests[0]!.messages[0]!;
    const text = system.content.map((p) => p.type === "text" ? p.text : "").join("");
    assertStringIncludes(text, "<available-skills>");
    assertStringIncludes(text, "brainstorm —");
    assertStringIncludes(text, "summarize-file —");
  } finally {
    await h.cleanup();
  }
});

Deno.test("the skill tool returns the body and the skill's directory", async () => {
  const h = await harness([
    {
      parts: [{
        kind: "tool-call",
        toolName: "skill",
        args: { name: "brainstorm", args: "naming" },
        toolCallId: "s1",
      }],
    },
    { parts: [{ kind: "text", text: "Diverging now." }] },
  ]);
  try {
    const agent = agentFor(h);
    let result: ToolResult | undefined;
    for await (const event of agent.prompt([{ type: "text", text: "help me name it" }])) {
      if (event.type === "tool-end") result = event.result;
    }
    assert(result);
    const text = (result.content[0] as { text: string }).text;
    assertStringIncludes(text, "Skill: brainstorm");
    assertStringIncludes(text, "Skill directory: ");
    assertStringIncludes(text, "Arguments: naming");
    assertStringIncludes(text, "## 1. Diverge");
  } finally {
    await h.cleanup();
  }
});

Deno.test("allowed-tools restricts the turn, and the restriction lifts afterwards", async () => {
  const h = await harness([
    {
      parts: [{
        kind: "tool-call",
        toolName: "skill",
        args: { name: "summarize-file" },
        toolCallId: "s1",
      }],
    },
    {
      parts: [
        { kind: "tool-call", toolName: "ls", args: {}, toolCallId: "t1" },
        { kind: "tool-call", toolName: "shell", args: { command: "echo nope" }, toolCallId: "t2" },
      ],
    },
    { parts: [{ kind: "text", text: "Summarised." }] },
  ]);
  try {
    h.ctx.permissions.setAutoAnswer(() => "allow-once");
    const agent = agentFor(h);
    const results = new Map<string, ToolResult>();
    for await (const event of agent.prompt([{ type: "text", text: "summarise it" }])) {
      if (event.type === "tool-end") results.set(event.toolCallId, event.result);
    }

    // `ls` is on the allowlist; `shell` is not.
    assertEquals(results.get("t1")?.isError, undefined);
    assertEquals(results.get("t2")?.isError, true);
    assertStringIncludes(
      (results.get("t2")!.content[0] as { text: string }).text,
      "The active skill limits this turn",
    );

    // A fresh turn is unrestricted again.
    h.provider.script([
      {
        parts: [{
          kind: "tool-call",
          toolName: "shell",
          args: { command: "echo ok" },
          toolCallId: "t3",
        }],
      },
      { parts: [{ kind: "text", text: "done" }] },
    ]);
    const after = new Map<string, ToolResult>();
    for await (const event of agent.prompt([{ type: "text", text: "now run something" }])) {
      if (event.type === "tool-end") after.set(event.toolCallId, event.result);
    }
    assertStringIncludes(
      (after.get("t3")!.content[0] as { text: string }).text,
      "ok",
    );
  } finally {
    await h.cleanup();
  }
});

Deno.test("an unknown skill name lists what is available", async () => {
  const h = await harness([
    { parts: [{ kind: "tool-call", toolName: "skill", args: { name: "nope" }, toolCallId: "s1" }] },
    { parts: [{ kind: "text", text: "ok" }] },
  ]);
  try {
    const agent = agentFor(h);
    let result: ToolResult | undefined;
    for await (const event of agent.prompt([{ type: "text", text: "go" }])) {
      if (event.type === "tool-end") result = event.result;
    }
    assertEquals(result?.isError, true);
    assertStringIncludes((result!.content[0] as { text: string }).text, "brainstorm");
  } finally {
    await h.cleanup();
  }
});

// ── User invocation and authoring ─────────────────────────────────────────────

Deno.test("every user-invocable skill gets a /name command producing a prompt", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    assert(h.ctx.commands.get("brainstorm"), "/brainstorm should be registered");

    const outcome = await h.ctx.commands.execute("/brainstorm what to call it", h.sessionId);
    assert(outcome.kind === "prompt");
    const text = (outcome.parts[0] as { text: string }).text;
    assertStringIncludes(text, "Skill: brainstorm");
    assertStringIncludes(text, "Arguments: what to call it");
    assertStringIncludes(text, "## 1. Diverge");
  } finally {
    await h.cleanup();
  }
});

Deno.test("a skill the agent authors is invocable on the very next step", async () => {
  const h = await harness([
    {
      parts: [{
        kind: "tool-call",
        toolName: "skill_create",
        args: {
          name: "weekly-review",
          description: "Run a weekly review over the last seven days of notes",
          instructions: "# Weekly review\n\n1. Read the notes.\n2. Summarise.",
          argumentHint: "[week]",
        },
        toolCallId: "c1",
      }],
    },
    { parts: [{ kind: "text", text: "Created it." }] },
  ]);
  try {
    h.ctx.permissions.setAutoAnswer(() => "allow-once");

    const agent = agentFor(h);
    const record = createRecorder(h.ctx.sessions, h.sessionId);
    for await (
      const event of agent.prompt([{ type: "text", text: "make me a weekly review skill" }])
    ) {
      await record(event);
    }

    // It exists on disk...
    assertEquals(h.ctx.skills.get("weekly-review")?.source, "user");
    assert(await Deno.stat(join(h.home, "skills", "weekly-review", "SKILL.md")));

    // ...it is offered to the model on the following step...
    const secondStepSystem = h.provider.requests[1]!.messages[0]!;
    const text = secondStepSystem.content.map((p) => p.type === "text" ? p.text : "").join("");
    assertStringIncludes(text, "weekly-review — Run a weekly review");

    // ...and the person can start it too.
    assert(h.ctx.commands.get("weekly-review"), "/weekly-review should be registered");
  } finally {
    await h.cleanup();
  }
});

Deno.test("a denied skill_create writes nothing", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    h.ctx.permissions.setAutoAnswer(() => "deny");
    const tool = h.ctx.tools.get("skill_create")!;
    const tctx: ToolContext = {
      toolCallId: "t1",
      turnId: "turn-1",
      signal: new AbortController().signal,
      cwd: h.home,
      sessionId: h.sessionId,
      ctx: h.ctx,
      onProgress: () => {},
      ask: () => Promise.reject(new Error("no ask")),
    };

    const result = await tool.execute(
      { name: "rejected", description: "no", instructions: "no" } as never,
      tctx,
    );
    assertEquals(result.isError, true);
    assertEquals(h.ctx.skills.get("rejected"), undefined);
  } finally {
    await h.cleanup();
  }
});

Deno.test("/skill list, show, new, and remove work end to end", async () => {
  const h = await harness([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    const listed = await h.ctx.commands.execute("/skill list", h.sessionId);
    assert(listed.kind === "message");
    assertStringIncludes(listed.text, "builtin");
    assertStringIncludes(listed.text, "brainstorm");

    const created = await h.ctx.commands.execute("/skill new my-flow", h.sessionId);
    assert(created.kind === "message");
    assertStringIncludes(created.text, "SKILL.md");
    assert(h.ctx.commands.get("my-flow"), "the new skill registers its own command");

    const shown = await h.ctx.commands.execute("/skill show my-flow", h.sessionId);
    assert(shown.kind === "message");
    assertStringIncludes(shown.text, "## Steps");

    const removed = await h.ctx.commands.execute("/skill remove my-flow", h.sessionId);
    assert(removed.kind === "message");
    assertEquals(h.ctx.skills.get("my-flow"), undefined);
    assertEquals(h.ctx.commands.get("my-flow"), undefined);

    // Built-ins refuse deletion, with a reason.
    const refused = await h.ctx.commands.execute("/skill remove brainstorm", h.sessionId);
    assert(refused.kind === "message");
    assertStringIncludes(refused.text, "built-in");
  } finally {
    await h.cleanup();
  }
});
