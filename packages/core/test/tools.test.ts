/** Built-in tool unit tests (PLAN.md §7.4). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Context } from "@cobble/kernel";
import type { AnyToolDef, ToolContext, ToolResult } from "@cobble/loop";
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  fetchTool,
  globTool,
  grepTool,
  htmlToText,
  lsTool,
  parseGitignore,
  ReadTracker,
  shellTool,
  unifiedDiff,
} from "../mod.ts";

interface Sandbox {
  dir: string;
  ctx: Context;
  reads: ReadTracker;
  call: <T>(tool: AnyToolDef, args: T, overrides?: Partial<ToolContext>) => Promise<ToolResult>;
  cleanup: () => Promise<void>;
}

async function sandbox(): Promise<Sandbox> {
  const dir = await Deno.makeTempDir({ prefix: "cobble-tools-" });
  const ctx = Context.create();
  const reads = new ReadTracker();

  return {
    dir,
    ctx,
    reads,
    call: (tool, args, overrides) => {
      const controller = new AbortController();
      const tctx: ToolContext = {
        toolCallId: "t1",
        turnId: "turn-1",
        signal: controller.signal,
        cwd: dir,
        sessionId: "s1",
        ctx,
        onProgress: () => {},
        ask: () => Promise.reject(new Error("no ask")),
        ...overrides,
      };
      return tool.execute(args as never, tctx);
    },
    cleanup: async () => {
      await ctx.stop();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

const textOf = (result: ToolResult): string =>
  result.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("");

// ── read ──────────────────────────────────────────────────────────────────────

Deno.test("read returns cat -n style numbered lines", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "a.txt"), "alpha\nbeta\ngamma");
    const result = await s.call(createReadTool({ reads: s.reads }), { path: "a.txt" });
    assertEquals(textOf(result), "1\talpha\n2\tbeta\n3\tgamma");
  } finally {
    await s.cleanup();
  }
});

Deno.test("read honours offset and limit and reports the window", async () => {
  const s = await sandbox();
  try {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    await Deno.writeTextFile(join(s.dir, "big.txt"), lines.join("\n"));
    const result = await s.call(createReadTool({ reads: s.reads }), {
      path: "big.txt",
      offset: 10,
      limit: 3,
    });
    const text = textOf(result);
    assertStringIncludes(text, "10\tline 10");
    assertStringIncludes(text, "12\tline 12");
    assertStringIncludes(text, "Showing lines 10–12 of 50");
  } finally {
    await s.cleanup();
  }
});

Deno.test("read returns an image part for image files", async () => {
  const s = await sandbox();
  try {
    // A 1×1 transparent PNG.
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      ),
      (c) => c.charCodeAt(0),
    );
    await Deno.writeFile(join(s.dir, "pixel.png"), png);
    const result = await s.call(createReadTool({ reads: s.reads }), { path: "pixel.png" });
    assertEquals(result.content[0]?.type, "image");
    assertEquals((result.content[0] as { mediaType: string }).mediaType, "image/png");
  } finally {
    await s.cleanup();
  }
});

Deno.test("read reports a missing file without throwing", async () => {
  const s = await sandbox();
  try {
    const result = await s.call(createReadTool({ reads: s.reads }), { path: "nope.txt" });
    assertEquals(result.isError, true);
    assertStringIncludes(textOf(result), "No such file");
  } finally {
    await s.cleanup();
  }
});

// ── write ─────────────────────────────────────────────────────────────────────

Deno.test("write creates a new file", async () => {
  const s = await sandbox();
  try {
    const result = await s.call(createWriteTool({ reads: s.reads }), {
      path: "nested/new.txt",
      content: "hello\nworld",
    });
    assertEquals(result.isError, undefined);
    assertEquals(await Deno.readTextFile(join(s.dir, "nested/new.txt")), "hello\nworld");
  } finally {
    await s.cleanup();
  }
});

Deno.test("write refuses to blind-overwrite a file that was never read", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "existing.txt"), "precious");
    const blocked = await s.call(createWriteTool({ reads: s.reads }), {
      path: "existing.txt",
      content: "clobbered",
    });
    assertEquals(blocked.isError, true);
    assertStringIncludes(textOf(blocked), "has not been read");
    assertEquals(await Deno.readTextFile(join(s.dir, "existing.txt")), "precious");

    // After a read, the same write is allowed.
    await s.call(createReadTool({ reads: s.reads }), { path: "existing.txt" });
    const allowed = await s.call(createWriteTool({ reads: s.reads }), {
      path: "existing.txt",
      content: "replaced",
    });
    assertEquals(allowed.isError, undefined);
    assertEquals(await Deno.readTextFile(join(s.dir, "existing.txt")), "replaced");
  } finally {
    await s.cleanup();
  }
});

// ── edit ──────────────────────────────────────────────────────────────────────

Deno.test("edit replaces a unique match and reports a diff", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "code.ts"), "const a = 1;\nconst b = 2;\n");
    const result = await s.call(createEditTool({ reads: s.reads }), {
      path: "code.ts",
      oldText: "const b = 2;",
      newText: "const b = 3;",
    });
    assertEquals(result.isError, undefined);
    assertEquals(await Deno.readTextFile(join(s.dir, "code.ts")), "const a = 1;\nconst b = 3;\n");

    const diff = (result.detail as { diff: string }).diff;
    assertStringIncludes(diff, "-const b = 2;");
    assertStringIncludes(diff, "+const b = 3;");
  } finally {
    await s.cleanup();
  }
});

Deno.test("edit names the problem on a non-unique or missing match", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "dup.ts"), "x\nx\n");

    const ambiguous = await s.call(createEditTool({ reads: s.reads }), {
      path: "dup.ts",
      oldText: "x",
      newText: "y",
    });
    assertEquals(ambiguous.isError, true);
    assertStringIncludes(textOf(ambiguous), "matches");

    const missing = await s.call(createEditTool({ reads: s.reads }), {
      path: "dup.ts",
      oldText: "zzz",
      newText: "y",
    });
    assertEquals(missing.isError, true);
    assertStringIncludes(textOf(missing), "No match");

    // replaceAll makes the ambiguous case explicit and allowed.
    const all = await s.call(createEditTool({ reads: s.reads }), {
      path: "dup.ts",
      oldText: "x",
      newText: "y",
      replaceAll: true,
    });
    assertEquals(all.isError, undefined);
    assertEquals(await Deno.readTextFile(join(s.dir, "dup.ts")), "y\ny\n");
  } finally {
    await s.cleanup();
  }
});

Deno.test("unifiedDiff produces hunks with context", () => {
  const diff = unifiedDiff("f.txt", "a\nb\nc\nd\ne\n", "a\nb\nCHANGED\nd\ne\n");
  assertStringIncludes(diff, "@@");
  assertStringIncludes(diff, "-c");
  assertStringIncludes(diff, "+CHANGED");
  assertStringIncludes(diff, " b");
});

// ── ls / glob / grep ──────────────────────────────────────────────────────────

Deno.test("ls lists entries with directories first", async () => {
  const s = await sandbox();
  try {
    await Deno.mkdir(join(s.dir, "sub"));
    await Deno.writeTextFile(join(s.dir, "z.txt"), "");
    await Deno.writeTextFile(join(s.dir, "sub/inner.txt"), "");

    const shallow = textOf(await s.call(lsTool, {}));
    assertStringIncludes(shallow, "sub/");
    assertStringIncludes(shallow, "z.txt");
    assertEquals(shallow.includes("inner.txt"), false);

    const deep = textOf(await s.call(lsTool, { depth: 2 }));
    assertStringIncludes(deep, "inner.txt");
  } finally {
    await s.cleanup();
  }
});

Deno.test("glob finds files newest first", async () => {
  const s = await sandbox();
  try {
    // Stamped rather than raced. Sleeping between two writes and trusting the
    // filesystem to notice is a bet on timestamp granularity, which differs per
    // platform; `Deno.utime` states the ordering the sort is meant to use.
    await Deno.writeTextFile(join(s.dir, "old.ts"), "");
    await Deno.writeTextFile(join(s.dir, "new.ts"), "");
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-01-01T00:01:00Z");
    await Deno.utime(join(s.dir, "old.ts"), older, older);
    await Deno.utime(join(s.dir, "new.ts"), newer, newer);

    const result = textOf(await s.call(globTool, { pattern: "*.ts" }));
    const lines = result.split("\n");
    assertEquals(lines[0], "new.ts");
    assertEquals(lines[1], "old.ts");
  } finally {
    await s.cleanup();
  }
});

Deno.test("grep finds matches and reports path:line", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "one.ts"), "const needle = 1;\nother\n");
    await Deno.writeTextFile(join(s.dir, "two.ts"), "nothing here\n");

    const result = textOf(await s.call(grepTool, { pattern: "needle" }));
    assertStringIncludes(result, "one.ts:1:");
    assertEquals(result.includes("two.ts"), false);
  } finally {
    await s.cleanup();
  }
});

Deno.test("grep honours .gitignore and skips binaries", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, ".gitignore"), "ignored/\n*.log\n");
    await Deno.mkdir(join(s.dir, "ignored"));
    await Deno.writeTextFile(join(s.dir, "ignored/hidden.ts"), "needle");
    await Deno.writeTextFile(join(s.dir, "debug.log"), "needle");
    await Deno.writeTextFile(join(s.dir, "visible.ts"), "needle");
    await Deno.writeFile(join(s.dir, "blob.bin"), new Uint8Array([110, 0, 101, 101]));

    const result = textOf(await s.call(grepTool, { pattern: "needle" }));
    assertStringIncludes(result, "visible.ts");
    assertEquals(result.includes("hidden.ts"), false);
    assertEquals(result.includes("debug.log"), false);
    assertEquals(result.includes("blob.bin"), false);
  } finally {
    await s.cleanup();
  }
});

Deno.test("grep reports an invalid regular expression", async () => {
  const s = await sandbox();
  try {
    const result = await s.call(grepTool, { pattern: "[unclosed" });
    assertEquals(result.isError, true);
    assertStringIncludes(textOf(result), "Invalid regular expression");
  } finally {
    await s.cleanup();
  }
});

Deno.test("gitignore parser handles anchors, directories, and negation", () => {
  const rules = parseGitignore("build/\n*.tmp\n!keep.tmp\n/root-only.txt\n");
  const matches = (path: string, isDir = false) => {
    let result = false;
    for (const rule of rules) if (rule.test(path, isDir)) result = !rule.negated;
    return result;
  };
  assertEquals(matches("build", true), true);
  assertEquals(matches("build", false), false);
  assertEquals(matches("a/b.tmp"), true);
  assertEquals(matches("keep.tmp"), false);
  assertEquals(matches("root-only.txt"), true);
  assertEquals(matches("nested/root-only.txt"), false);
});

// ── shell ─────────────────────────────────────────────────────────────────────

Deno.test("shell merges stdout and stderr and reports the exit code", async () => {
  const s = await sandbox();
  try {
    const ok = await s.call(shellTool, { command: "echo hello" });
    assert(!ok.isError);
    assertStringIncludes(textOf(ok), "hello");

    // cmd.exe separates commands with `&`, not `;` — the POSIX line runs as a
    // single echo there and exits 0, which is not what this is testing.
    const failing = Deno.build.os === "windows"
      ? "echo oops 1>&2 & exit 3"
      : "echo oops >&2; exit 3";
    const bad = await s.call(shellTool, { command: failing });
    assertEquals(bad.isError, true);
    assertStringIncludes(textOf(bad), "oops");
    assertStringIncludes(textOf(bad), "Exit code 3");
  } finally {
    await s.cleanup();
  }
});

Deno.test("shell kills the process tree on timeout", async () => {
  const s = await sandbox();
  try {
    const started = performance.now();
    const result = await s.call(shellTool, { command: "sleep 10", timeoutMs: 200 });
    const elapsed = performance.now() - started;
    assertEquals(result.isError, true);
    assertStringIncludes(textOf(result), "Timed out");
    assert(elapsed < 3000, `expected a prompt kill, took ${elapsed.toFixed(0)}ms`);
  } finally {
    await s.cleanup();
  }
});

Deno.test("shell runs in the session working directory", async () => {
  const s = await sandbox();
  try {
    await Deno.writeTextFile(join(s.dir, "marker.txt"), "");
    const result = textOf(await s.call(shellTool, { command: "ls" }));
    assertStringIncludes(result, "marker.txt");
  } finally {
    await s.cleanup();
  }
});

// ── fetch ─────────────────────────────────────────────────────────────────────

Deno.test("htmlToText keeps headings, list items, and link targets", () => {
  const text = htmlToText(
    `<html><head><style>x{}</style></head><body>
      <h1>Title</h1><p>Hello &amp; welcome</p>
      <ul><li>one</li><li><a href="https://example.com">Example</a></li></ul>
      <script>bad()</script>
    </body></html>`,
  );
  assertStringIncludes(text, "# Title");
  assertStringIncludes(text, "Hello & welcome");
  assertStringIncludes(text, "- one");
  assertStringIncludes(text, "Example (https://example.com)");
  assertEquals(text.includes("bad()"), false);
  assertEquals(text.includes("<"), false);
});

Deno.test("fetch converts HTML and reports the status", async () => {
  const s = await sandbox();
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    () =>
      new Response("<h1>Docs</h1><p>Body text</p>", {
        headers: { "content-type": "text/html" },
      }),
  );
  try {
    const port = (server.addr as Deno.NetAddr).port;
    const result = await s.call(fetchTool, { url: `http://127.0.0.1:${port}/` });
    const text = textOf(result);
    assertStringIncludes(text, "200 OK");
    assertStringIncludes(text, "# Docs");
    assertStringIncludes(text, "Body text");
  } finally {
    await server.shutdown();
    await s.cleanup();
  }
});

Deno.test("fetch refuses a non-http protocol", async () => {
  const s = await sandbox();
  try {
    const result = await s.call(fetchTool, { url: "file:///etc/passwd" });
    assertEquals(result.isError, true);
    assertStringIncludes(textOf(result), "Only http and https");
  } finally {
    await s.cleanup();
  }
});
