/**
 * The ask seam (PLAN.md §8.1), and what happens when nobody answers.
 *
 * A parked question is the one place a turn can wait indefinitely on a human.
 * Pressing Stop has to release it — and release it as *cancelled*, because an
 * empty answer is something the model would read and act on.
 */

import { assert, assertEquals } from "@std/assert";
import type { AskAnswer, ToolContext } from "@cobble/loop";
import { Asks, createAskTool } from "../mod.ts";

const question = (text: string) => ({
  questions: [{ id: "q", question: text, kind: "text" as const }],
});

/** A tool context that answers however the test says. */
function toolContext(ask: ToolContext["ask"]): ToolContext {
  return {
    toolCallId: "t1",
    turnId: "turn-1",
    signal: new AbortController().signal,
    cwd: "/tmp",
    ctx: undefined as never,
    onProgress: () => {},
    ask,
  };
}

Deno.test("cancel releases a parked question without answering it", async () => {
  const answered: AskAnswer[] = [];
  const asks = new Asks(() => {}, (_pending, answer) => answered.push(answer));

  const pending = asks.ask("s1", question("Which folder?"));
  assertEquals(asks.pending().length, 1);

  assertEquals(asks.cancel("s1"), 1);
  const answer = await pending;

  assertEquals(answer.cancelled, true);
  assertEquals(answer.answers, {});
  assertEquals(asks.pending().length, 0);
  // Recorded, so the transcript says the question went unanswered rather than
  // silently dropping it.
  assertEquals(answered.length, 1);
  assertEquals(answered[0]?.cancelled, true);
});

Deno.test("cancel touches only the session it names", async () => {
  const asks = new Asks(() => {}, () => {});
  const mine = asks.ask("s1", question("Mine?"));
  asks.ask("s2", question("Theirs?"));

  assertEquals(asks.cancel("s1"), 1);
  assertEquals((await mine).cancelled, true);

  // Another session's turn is still running, and its question still stands.
  assertEquals(asks.pending().length, 1);
  assertEquals(asks.pending()[0]?.sessionId, "s2");
});

Deno.test("cancelAll releases every session, for shutdown", async () => {
  const asks = new Asks(() => {}, () => {});
  const a = asks.ask("s1", question("A?"));
  const b = asks.ask("s2", question("B?"));

  asks.cancelAll();
  assertEquals((await a).cancelled, true);
  assertEquals((await b).cancelled, true);
  assertEquals(asks.pending().length, 0);
});

Deno.test("a cancelled question produces an error, never a blank answer", async () => {
  const tool = createAskTool(new Asks(() => {}, () => {}));

  const result = await tool.execute(
    { questions: [{ id: "q", question: "Which folder?", kind: "text" }] },
    toolContext(() => Promise.resolve({ answers: {}, cancelled: true })),
  );

  assertEquals(result.isError, true);
  // Formatting a blank would put "(no answer)" in front of the model as though
  // the person had said something.
  const part = result.content[0];
  assert(part?.type === "text");
  assert(!part.text.includes("no answer"), part.text);
});

Deno.test("a real answer still reaches the model as text", async () => {
  const tool = createAskTool(new Asks(() => {}, () => {}));

  const result = await tool.execute(
    { questions: [{ id: "q", question: "Which folder?", kind: "text" }] },
    toolContext(() => Promise.resolve({ answers: { q: { text: "Documents" } } })),
  );

  assertEquals(result.isError, undefined);
  const part = result.content[0];
  assert(part?.type === "text");
  assert(part.text.includes("Documents"), part.text);
});
