/**
 * Thread (PLAN.md §12.2).
 *
 * Renders from **records**, with streaming deltas painted into a pending bubble
 * that its record replaces. Sticks to the bottom while streaming unless the
 * person has scrolled up, and windows the list past 300 records.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EMPTY, useActiveRecords, useStore } from "../../lib/store.ts";
import type { ContentPart, SessionRecord } from "../../lib/types.ts";
import { Markdown } from "./Markdown.tsx";
import { collectToolCalls, type ToolCall, ToolGroup } from "./ToolCard.tsx";
import { AskCard, ErrorCard, PermissionCard } from "./Cards.tsx";

/** Records past this count are windowed (§15.3). */
const WINDOW_THRESHOLD = 300;
const WINDOW_SIZE = 200;

export function Thread() {
  const records = useActiveRecords();
  const sessionId = useStore((s) => s.activeSessionId);
  // Selectors must return stable references; the filtering happens below.
  const pending = useStore((s) => (sessionId ? s.pendingBlocks[sessionId] ?? EMPTY : EMPTY));
  const allAsks = useStore((s) => s.asks);
  const allPermissions = useStore((s) => s.permissions);
  const asks = useMemo(
    () => allAsks.filter((a) => a.sessionId === sessionId),
    [allAsks, sessionId],
  );
  const permissions = useMemo(
    () => allPermissions.filter((p) => p.sessionId === sessionId),
    [allPermissions, sessionId],
  );
  const running = useStore((s) => (sessionId ? s.turnState[sessionId] === "running" : false));

  const scroller = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(true);

  // Stick to the bottom while streaming, unless the person scrolled away.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !stuck) return;
    element.scrollTop = element.scrollHeight;
  }, [records.length, pending, asks.length, permissions.length, stuck]);

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const onScroll = () => {
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      setStuck(distance < 48);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, []);

  const toolCalls = useMemo(() => collectToolCalls(records), [records]);
  // Which calls the assistant message already accounts for. Anything else is a
  // call that has been requested but whose step has not ended — most often one
  // waiting on approval — and it gets its own card so the thread is live rather
  // than lurching a whole step at a time.
  const covered = useMemo(() => coveredByAssistant(records), [records]);
  const visible = records.length > WINDOW_THRESHOLD ? records.slice(-WINDOW_SIZE) : records;
  const hidden = records.length - visible.length;

  return (
    <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
      <div
        ref={scroller}
        aria-live="polite"
        style={{
          height: "100%",
          overflowY: "auto",
          // Never sideways. Anything genuinely wide — a code block, a table —
          // scrolls inside its own box; the thread itself does not move.
          overflowX: "hidden",
          padding: "var(--sp-5) var(--sp-5) var(--sp-4)",
        }}
      >
        <div
          data-thread
          style={{
            maxWidth: 760,
            margin: "0 auto",
            display: "grid",
            // `minmax(0, 1fr)`, not the implicit `auto`: a grid track sized to
            // `auto` takes its *min-content* width from its widest child, so one
            // 400-character token — a URL, a hash, a base64 blob — stretches the
            // whole thread past this max-width and the column starts scrolling.
            gridTemplateColumns: "minmax(0, 1fr)",
            gap: "var(--sp-2)",
          }}
        >
          {hidden > 0 && (
            <div className="dim" style={{ fontSize: "var(--fs-0)", textAlign: "center" }}>
              {hidden} earlier messages not shown
            </div>
          )}

          {visible.map((record, index) => (
            <Entry
              key={record.id}
              record={record}
              previous={visible[index - 1]}
              toolCalls={toolCalls}
              covered={covered}
            />
          ))}

          {pending.map((block) => <PendingBubble key={block.blockId} block={block} />)}

          {asks.map((ask) => <AskCard key={ask.askId} askId={ask.askId} request={ask.request} />)}

          {permissions.map((permission) => (
            <PermissionCard key={permission.permId} request={permission} />
          ))}

          {running && pending.length === 0 && asks.length === 0 && permissions.length === 0 && (
            <div className="dim" style={{ fontSize: "var(--fs-1)" }}>Working…</div>
          )}
        </div>
      </div>

      {!stuck && (
        <button
          type="button"
          className="btn"
          onClick={() => {
            setStuck(true);
            const element = scroller.current;
            if (element) element.scrollTop = element.scrollHeight;
          }}
          style={{
            position: "absolute",
            bottom: "var(--sp-3)",
            left: "50%",
            transform: "translateX(-50%)",
            boxShadow: "var(--shadow-2)",
          }}
        >
          ↓ Latest
        </button>
      )}
    </div>
  );
}

/** Tool calls the assistant message already renders, so they are not doubled. */
export function coveredByAssistant(records: SessionRecord[]): Set<string> {
  const covered = new Set<string>();
  for (const record of records) {
    if (record.type !== "assistant") continue;
    for (const part of record.message.content) {
      if (part.type === "tool-call") covered.add(part.toolCallId);
    }
  }
  return covered;
}

/** One record, plus the day divider that may precede it. */
function Entry(
  { record, previous, toolCalls, covered }: {
    record: SessionRecord;
    previous?: SessionRecord;
    toolCalls: Map<string, ToolCall>;
    covered: Set<string>;
  },
) {
  const divider = needsDayDivider(record, previous)
    ? <DayDivider date={new Date(record.ts)} />
    : null;

  const body = renderRecord(record, toolCalls, covered);
  if (!body) return divider;

  return (
    <>
      {divider}
      {body}
    </>
  );
}

function renderRecord(
  record: SessionRecord,
  toolCalls: Map<string, ToolCall>,
  covered: Set<string>,
): React.ReactNode {
  switch (record.type) {
    case "user":
      return <UserBubble record={record} />;

    case "assistant": {
      const parts = record.message.content;
      return (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr)",
            gap: "var(--sp-1)",
          }}
        >
          {parts.map((part, index) => (
            <AssistantPart key={index} part={part} toolCalls={toolCalls} />
          ))}
        </div>
      );
    }

    case "summary":
      return <SummaryDivider record={record} />;

    case "model-change":
      return (
        <SystemNote>
          Model {record.model.provider}/{record.model.model}
          {record.reasoning ? ` · reasoning ${record.reasoning}` : ""}
        </SystemNote>
      );

    case "cwd-change":
      return <SystemNote>Folder {record.cwd}</SystemNote>;

    case "ask-answer":
      return null; // shown by the frozen ask card via its `ask` record

    case "ask":
      return null; // pending asks render live; answered ones fold into the log

    case "info":
      // An error is the one thing in the log a person has to act on, so it gets
      // a card with the action rather than a dim line they have to interpret.
      return record.level === "error"
        ? <ErrorCard text={record.text} code={record.code} />
        : <SystemNote>{record.text}</SystemNote>;

    case "permission-answer":
      return record.decision === "deny" ? <SystemNote danger>Declined</SystemNote> : null;

    // Normally folded into the assistant message that requested it; rendered
    // here only while that message is still to come.
    case "tool-call":
      return covered.has(record.toolCallId) ? null : (
        <ToolGroup
          calls={[
            toolCalls.get(record.toolCallId) ?? {
              toolCallId: record.toolCallId,
              toolName: record.toolName,
              args: record.args,
            },
          ]}
        />
      );

    // Folded into their messages, or invisible by design.
    case "tool-result":
    case "permission-request":
    case "session-meta":
    case "turn":
      return null;
  }
}

function AssistantPart(
  { part, toolCalls }: { part: ContentPart; toolCalls: Map<string, ToolCall> },
) {
  switch (part.type) {
    case "text":
      return <Markdown text={part.text} />;

    case "reasoning":
      return <ReasoningBlock text={part.text} />;

    case "tool-call": {
      const call = toolCalls.get(part.toolCallId) ?? {
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        args: part.args,
      };
      return <ToolGroup calls={[call]} />;
    }

    case "image":
      return (
        <img
          src={`data:${part.mediaType};base64,${part.data}`}
          alt=""
          style={{ maxWidth: "100%", borderRadius: "var(--r-2)" }}
        />
      );

    case "tool-result":
      return null;
  }
}

function UserBubble({ record }: { record: Extract<SessionRecord, { type: "user" }> }) {
  const text = record.message.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  const images = record.message.content.filter((p) => p.type === "image");

  return (
    <div
      style={{
        display: "flex",
        justifyContent: "flex-end",
        margin: "var(--sp-5) 0 var(--sp-3)",
      }}
    >
      <div
        style={{
          maxWidth: "76%",
          minWidth: 0,
          background: "var(--accent-soft)",
          borderRadius: "var(--r-4)",
          borderTopRightRadius: "var(--r-1)",
          padding: "var(--sp-2) var(--sp-3)",
          display: "grid",
          gap: "var(--sp-2)",
        }}
      >
        {text && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>}

        {(record.attachments?.length ?? 0) > 0 && (
          <div className="row" style={{ flexWrap: "wrap", gap: "var(--sp-1)" }}>
            {record.attachments!.map((attachment, index) => (
              <span key={index} className="chip">{attachment.label}</span>
            ))}
          </div>
        )}

        {images.length > 0 && (
          <div className="row" style={{ flexWrap: "wrap", gap: "var(--sp-1)" }}>
            {images.map((image, index) => (
              <img
                key={index}
                src={`data:${(image as { mediaType: string }).mediaType};base64,${
                  (image as { data: string }).data
                }`}
                alt=""
                style={{ maxHeight: 96, borderRadius: "var(--r-1)" }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Collapsed by default; the first line is enough to know whether to look. */
function ReasoningBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const firstLine = text.split("\n").find((l) => l.trim()) ?? "";

  return (
    <div style={{ margin: "var(--sp-1) 0" }}>
      <button
        type="button"
        className="row dim"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ fontSize: "var(--fs-1)", fontStyle: "italic", textAlign: "left", width: "100%" }}
      >
        <span aria-hidden>{open ? "⌄" : "›"}</span>
        <span>Reasoning</span>
        {!open && (
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {firstLine}
          </span>
        )}
      </button>
      {open && (
        <div
          className="dim"
          style={{
            fontSize: "var(--fs-1)",
            fontStyle: "italic",
            whiteSpace: "pre-wrap",
            paddingLeft: "var(--sp-4)",
            borderLeft: "1px solid var(--border)",
            marginTop: "var(--sp-1)",
          }}
        >
          {text}
        </div>
      )}
    </div>
  );
}

function PendingBubble({ block }: { block: import("../../lib/types.ts").PendingBlock }) {
  if (block.kind === "reasoning") {
    return (
      <div className="dim" style={{ fontSize: "var(--fs-1)", fontStyle: "italic" }}>
        Reasoning{block.done ? "" : " ▍"}
      </div>
    );
  }

  if (block.kind === "tool-args") {
    return (
      <div className="row dim" style={{ fontSize: "var(--fs-1)" }}>
        <span>{block.meta?.toolName ?? "tool"}</span>
        <span>…</span>
      </div>
    );
  }

  return (
    <div>
      <Markdown text={block.text} />
      {!block.done && <span aria-hidden style={{ color: "var(--text-3)" }}>▍</span>}
    </div>
  );
}

function SummaryDivider({ record }: { record: Extract<SessionRecord, { type: "summary" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ margin: "var(--sp-4) 0" }}>
      <div className="row" style={{ gap: "var(--sp-2)" }}>
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
        <button
          type="button"
          className="dim"
          onClick={() => setOpen((v) => !v)}
          style={{ fontSize: "var(--fs-0)" }}
        >
          Compacted · {record.trigger} {open ? "⌄" : "›"}
        </button>
        <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
      </div>
      {open && (
        <div
          className="muted"
          style={{
            marginTop: "var(--sp-2)",
            padding: "var(--sp-2)",
            border: "1px solid var(--border)",
            borderRadius: "var(--r-2)",
            fontSize: "var(--fs-1)",
            whiteSpace: "pre-wrap",
          }}
        >
          {record.text}
        </div>
      )}
    </div>
  );
}

function SystemNote({ children, danger }: { children: React.ReactNode; danger?: boolean }) {
  return (
    <div
      style={{
        fontFamily: "var(--mono)",
        fontSize: "var(--fs-0)",
        color: danger ? "var(--danger)" : "var(--text-3)",
        padding: "2px 0",
        whiteSpace: "pre-wrap",
      }}
    >
      › {children}
    </div>
  );
}

function DayDivider({ date }: { date: Date }) {
  return (
    <div className="row" style={{ gap: "var(--sp-2)", margin: "var(--sp-4) 0 var(--sp-2)" }}>
      <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
      <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
        {date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
      </span>
      <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
    </div>
  );
}

function needsDayDivider(record: SessionRecord, previous?: SessionRecord): boolean {
  if (!previous) return false;
  return new Date(record.ts).toDateString() !== new Date(previous.ts).toDateString();
}
