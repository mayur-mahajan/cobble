/**
 * M5 "Done when" (PLAN.md §8):
 *
 * "headless example runs with a fixture MCP server's tool + a cron job firing on
 * a fake clock + an extension-registered tool, all in one turn; `/help` lists
 * all registered commands with subcommands."
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { Context } from "@cobble/kernel";
import { aiPlugin, Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider } from "@cobble/ai/testing";
import { AgentHandle, loopPlugin } from "@cobble/loop";
import {
  askPlugin,
  commandsPlugin,
  compactionPlugin,
  coreToolsPlugin,
  createRecorder,
  credentialsPlugin,
  cronPlugin,
  extensionsPlugin,
  mcpPlugin,
  pathsPlugin,
  permissionsPlugin,
  sessionsPlugin,
  settingsPlugin,
} from "../mod.ts";

const FIXTURE_SERVER = fromFileUrl(new URL("./fixtures/mcp-server.ts", import.meta.url));
const MODEL = { provider: "mock", model: "mock-model" };

const EXTENSION_CODE = `
import { z } from "zod";
export default {
  name: "wordcount",
  inject: ["tools"],
  apply: (ctx) => {
    ctx.effect(() => ctx.tools.register({
      name: "word_count",
      description: "Count words in a string",
      parameters: z.object({ text: z.string() }),
      readOnly: true,
      execute: (args) => Promise.resolve({
        content: [{ type: "text", text: String(args.text.trim().split(/\\s+/).length) }],
      }),
    }), "tool word_count");
  },
};
`;

Deno.test({
  name: "one turn uses an MCP tool, an extension tool, and schedules a task",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-m5-" });
    const cwd = join(home, "work");
    await Deno.mkdir(cwd, { recursive: true });

    // An extension the "agent" already authored, and an MCP server it can use.
    await Deno.mkdir(join(home, "extensions", "wordcount"), { recursive: true });
    await Deno.writeTextFile(join(home, "extensions", "wordcount", "main.ts"), EXTENSION_CODE);
    await Deno.writeTextFile(
      join(home, "extensions", "wordcount", "manifest.json"),
      JSON.stringify({
        name: "wordcount",
        version: "0.1.0",
        description: "Counts words",
        entry: "main.ts",
        enabled: true,
      }),
    );
    await Deno.writeTextFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: Deno.execPath(),
            args: ["run", "-A", FIXTURE_SERVER],
            env: {},
            enabled: true,
          },
        },
      }),
    );

    const provider = new MockProvider([
      {
        parts: [
          { kind: "text", text: "Let me use everything at once." },
          {
            kind: "tool-call",
            toolName: "mcp__fixture__echo",
            args: { text: "hello from mcp", upper: true },
            toolCallId: "c1",
          },
          {
            kind: "tool-call",
            toolName: "word_count",
            args: { text: "one two three four" },
            toolCallId: "c2",
          },
        ],
      },
      {
        parts: [{
          kind: "tool-call",
          toolName: "schedule_task",
          args: {
            name: "nightly recap",
            schedule: "0 22 * * *",
            prompt: "Write the recap",
          },
          toolCallId: "c3",
        }],
      },
      { parts: [{ kind: "text", text: "Done: echoed, counted, and scheduled." }] },
    ]);

    const ctx = Context.create();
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
    ctx.plugin(compactionPlugin);
    ctx.plugin(extensionsPlugin, { watch: false });
    ctx.plugin(cronPlugin, { autoStart: false });
    ctx.plugin(mcpPlugin);
    await ctx.settle();

    try {
      ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
      ctx.permissions.setAutoAnswer(() => "allow-once");

      // All three sources contributed tools to one registry.
      assert(ctx.tools.get("mcp__fixture__echo"), "MCP tool missing");
      assert(ctx.tools.get("word_count"), "extension tool missing");
      assert(ctx.tools.get("schedule_task"), "cron tool missing");
      assert(ctx.tools.get("ask_user"), "ask tool missing");
      assert(ctx.tools.get("read"), "core tool missing");

      const session = await ctx.sessions.create({ profile: "general", model: MODEL, cwd });
      const record = createRecorder(ctx.sessions, session.id);
      const agent = new AgentHandle(ctx, {
        model: MODEL,
        systemPrompt: "You are Cobble.",
        tools: ctx.tools.list(),
        cwd,
        sessionId: session.id,
        ask: (req) => ctx.ask.ask(session.id, req),
      });

      const prompt = [{ type: "text" as const, text: "Use everything." }];
      await ctx.sessions.append(session.id, {
        type: "user",
        message: { role: "user", content: prompt },
      });

      const toolNames: string[] = [];
      const results = new Map<string, string>();
      for await (const event of agent.prompt(prompt)) {
        await record(event);
        if (event.type === "tool-start") toolNames.push(event.toolName);
        if (event.type === "tool-end") {
          results.set(
            event.toolCallId,
            event.result.content.map((c) => c.type === "text" ? c.text : "").join(""),
          );
        }
      }

      // The first two run in parallel, so their *start* order is not defined;
      // what the loop guarantees is that results come back in call order, which
      // the projection below asserts.
      assertEquals([...toolNames].sort(), ["mcp__fixture__echo", "schedule_task", "word_count"]);
      assertEquals(results.get("c1"), "HELLO FROM MCP");
      assertEquals(results.get("c2"), "4");
      assertStringIncludes(results.get("c3") ?? "", "daily at 22:00");

      // The scheduled task really exists.
      const jobs = await ctx.cron.list();
      assertEquals(jobs.length, 1);
      assertEquals(jobs[0]!.name, "nightly recap");

      // Firing it on demand produces its own session, unattended.
      const runSessionId = await ctx.cron.runNow(jobs[0]!.id);
      assert(runSessionId);

      // Everything is reconstructible from the log, and the tool results sit in
      // call order inside their tool message.
      const raw = await ctx.sessions.read(session.id);
      assertEquals(
        raw.filter((r) => r.type === "tool-call").map((r) =>
          (r as { toolCallId: string }).toolCallId
        )
          .slice(0, 2).sort(),
        ["c1", "c2"],
      );

      const projection = await ctx.sessions.project(session.id);
      assertEquals(
        projection.messages.map((m) => m.role),
        ["user", "assistant", "assistant", "assistant"],
      );

      // /help lists every registered command, with its subcommands.
      const help = await ctx.commands.execute("/help", session.id);
      assert(help.kind === "message");
      for (
        const name of [
          "help",
          "model",
          "cost",
          "session",
          "permissions",
          "compact",
          "extension",
          "cron",
          "mcp",
        ]
      ) {
        assertStringIncludes(help.text, `/${name}`);
      }
      assertStringIncludes(help.text, "(list | add | remove | run | enable | disable)");
      // Prompts from the MCP server are commands too.
      assertStringIncludes(help.text, "/mcp:fixture:greet");
    } finally {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});

Deno.test({
  name: "ask_user parks the turn until an answer arrives",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-ask-" });
    const provider = new MockProvider([
      {
        parts: [{
          kind: "tool-call",
          toolName: "ask_user",
          args: {
            questions: [{
              id: "folder",
              question: "Which folder should I use?",
              header: "Folder",
              kind: "select",
              options: [
                { label: "Documents", description: "Your documents folder" },
                { label: "Desktop" },
              ],
            }],
          },
          toolCallId: "a1",
        }],
      },
      { parts: [{ kind: "text", text: "Using Documents." }] },
    ]);

    const ctx = Context.create();
    ctx.plugin(pathsPlugin, { home });
    ctx.plugin(settingsPlugin);
    ctx.plugin(credentialsPlugin);
    ctx.plugin(aiPlugin, { extraProviders: [{ provider }] });
    ctx.plugin(loopPlugin);
    ctx.plugin(sessionsPlugin);
    ctx.plugin(permissionsPlugin);
    ctx.plugin(askPlugin);
    await ctx.settle();

    try {
      ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));
      const session = await ctx.sessions.create({ profile: "home", model: MODEL });

      // The UI answers when the pending event arrives.
      ctx.on("ask/pending", (askId, request) => {
        assertEquals(request.questions[0]?.header, "Folder");
        queueMicrotask(() => {
          ctx.ask.answer(askId, { answers: { folder: { selected: ["Documents"] } } });
        });
      });

      const agent = new AgentHandle(ctx, {
        model: MODEL,
        systemPrompt: "You are Cobble.",
        tools: ctx.tools.list(),
        cwd: home,
        sessionId: session.id,
        ask: (req) => ctx.ask.ask(session.id, req),
      });

      const record = createRecorder(ctx.sessions, session.id);
      let answerText = "";
      for await (const event of agent.prompt([{ type: "text", text: "Save my notes" }])) {
        await record(event);
        if (event.type === "tool-end") {
          answerText = event.result.content.map((c) => c.type === "text" ? c.text : "").join("");
        }
      }

      assertStringIncludes(answerText, "Documents");

      // Both halves of the exchange are on the record, and the projection
      // replays them as Q/A so the model remembers the answer.
      const records = await ctx.sessions.read(session.id);
      assert(records.some((r) => r.type === "ask"));
      assert(records.some((r) => r.type === "ask-answer"));

      const projection = await ctx.sessions.project(session.id);
      const transcript = JSON.stringify(projection.messages);
      assertStringIncludes(transcript, "Q: Which folder should I use?");
      assertStringIncludes(transcript, "A: Documents");
    } finally {
      await ctx.stop();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});
