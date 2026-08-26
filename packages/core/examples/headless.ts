#!/usr/bin/env -S deno run -A
/**
 * Headless harness (PLAN.md §7.4 "Done when").
 *
 * Boots the kernel with the M4 bundle, runs a multi-tool turn against a scripted
 * MockProvider with permissions in "ask" mode auto-answered, and prints the
 * resulting JSONL plus its projection — demonstrating that the projection
 * round-trips the log.
 *
 * Run: `deno run -A packages/core/examples/headless.ts`
 */

import { Context } from "@cobble/kernel";
import { aiPlugin } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { AgentHandle, loopPlugin } from "@cobble/loop";
import {
  coreToolsPlugin,
  createRecorder,
  credentialsPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
} from "../mod.ts";
import { Catalog } from "@cobble/ai";

export interface HeadlessResult {
  sessionId: string;
  jsonl: string;
  messages: unknown[];
  toolNames: string[];
  permissionDecisions: string[];
  totalCostUsd: number;
}

const MODEL = { provider: "mock", model: "mock-model" };

/** The turn the mock model performs: read a file, write one, then summarise. */
export function defaultScript(): ScriptedStep[] {
  return [
    {
      parts: [
        { kind: "text", text: "Let me look at the notes." },
        { kind: "tool-call", toolName: "read", args: { path: "notes.md" }, toolCallId: "c1" },
        { kind: "tool-call", toolName: "ls", args: {}, toolCallId: "c2" },
      ],
    },
    {
      parts: [{
        kind: "tool-call",
        toolName: "write",
        args: { path: "summary.md", content: "# Summary\n\nOne idea.\n" },
        toolCallId: "c3",
      }],
    },
    { parts: [{ kind: "text", text: "Wrote summary.md." }] },
  ];
}

export async function runHeadless(options: {
  home: string;
  cwd: string;
  script?: ScriptedStep[];
  /** Auto-answer for every permission prompt; defaults to allowing once. */
  autoAnswer?: "allow-once" | "allow-always" | "deny";
}): Promise<HeadlessResult> {
  const ctx = Context.create();
  const provider = new MockProvider(options.script ?? defaultScript());
  const decisions: string[] = [];

  ctx.plugin(pathsPlugin, { home: options.home });
  ctx.plugin(settingsPlugin);
  ctx.plugin(credentialsPlugin);
  ctx.plugin(aiPlugin, { extraProviders: [{ provider }] });
  ctx.plugin(loopPlugin);
  ctx.plugin(sessionsPlugin);
  ctx.plugin(permissionsPlugin);
  ctx.plugin(coreToolsPlugin);

  await ctx.settle();
  ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));

  // No human is present, so every prompt resolves from policy (§8.5).
  ctx.permissions.setAutoAnswer(() => options.autoAnswer ?? "allow-once");
  ctx.on("permission/resolved", (_permId, decision) => decisions.push(decision));

  const session = await ctx.sessions.create({
    profile: "general",
    model: MODEL,
    cwd: options.cwd,
  });

  const record = createRecorder(ctx.sessions, session.id);
  const toolNames: string[] = [];

  const agent = new AgentHandle(ctx, {
    model: MODEL,
    systemPrompt: "You are Cobble, running headless.",
    tools: ctx.tools.list(),
    cwd: options.cwd,
    sessionId: session.id,
    ask: () => Promise.resolve({ answers: { q: { text: "no human is present" } } }),
  });

  const prompt = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "Summarise the notes." }],
  };
  await ctx.sessions.append(session.id, { type: "user", message: prompt });

  for await (const event of agent.prompt(prompt.content)) {
    await record(event);
    if (event.type === "tool-start") toolNames.push(event.toolName);
  }

  const projection = await ctx.sessions.project(session.id);
  const jsonl = await Deno.readTextFile(`${ctx.paths.sessions}/${session.id}.jsonl`);

  await ctx.stop();

  return {
    sessionId: session.id,
    jsonl,
    messages: projection.messages,
    toolNames,
    permissionDecisions: decisions,
    totalCostUsd: projection.totalCost.total,
  };
}

if (import.meta.main) {
  const home = await Deno.makeTempDir({ prefix: "cobble-headless-" });
  const cwd = `${home}/work`;
  await Deno.mkdir(cwd, { recursive: true });
  await Deno.writeTextFile(`${cwd}/notes.md`, "- one idea\n- another\n");

  const result = await runHeadless({ home, cwd });

  console.log(`session ${result.sessionId}`);
  console.log(`tools   ${result.toolNames.join(", ")}`);
  console.log(`perms   ${result.permissionDecisions.join(", ") || "(none needed)"}`);
  console.log(`\n--- ${result.jsonl.trimEnd().split("\n").length} JSONL records ---`);
  for (const line of result.jsonl.trimEnd().split("\n")) {
    const record = JSON.parse(line);
    console.log(`${record.type.padEnd(18)} ${record.id}`);
  }
  console.log(`\n--- projection: ${result.messages.length} messages ---`);
  console.log(JSON.stringify(result.messages, null, 2));
  console.log(`\nwrote ${cwd}/summary.md`);
  console.log(`home: ${home}`);
}
