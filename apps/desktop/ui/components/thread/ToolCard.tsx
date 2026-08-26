/**
 * Tool cards (PLAN.md §12.2).
 *
 * Collapsed by default to one row: status, label, summary, duration. Errors
 * render expanded, because an error the person cannot see is an error they will
 * ask about.
 */

import { useEffect, useState } from "react";
import type { SessionRecord, ToolResult } from "../../lib/types.ts";
import { useStore } from "../../lib/store.ts";
import { DiffView } from "./DiffView.tsx";

export interface ToolCall {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result?: ToolResult;
  durationMs?: number;
}

/** Pair tool-call records with their results, in call order. */
export function collectToolCalls(records: SessionRecord[]): Map<string, ToolCall> {
  const calls = new Map<string, ToolCall>();
  for (const record of records) {
    if (record.type === "tool-call") {
      calls.set(record.toolCallId, {
        toolCallId: record.toolCallId,
        toolName: record.toolName,
        args: record.args,
      });
    } else if (record.type === "tool-result") {
      const existing = calls.get(record.toolCallId);
      if (existing) existing.result = record.result;
    }
  }
  return calls;
}

function summarize(call: ToolCall): string {
  const args = call.args as Record<string, unknown> | undefined;
  if (!args) return "";
  // Mirror the tools' own `summarize` for the shapes the built-ins produce.
  for (const key of ["path", "command", "pattern", "url", "name", "id"]) {
    const value = args[key];
    if (typeof value === "string") {
      return value.length > 64 ? `${value.slice(0, 61)}…` : value;
    }
  }
  const keys = Object.keys(args);
  return keys.length > 0 ? keys.slice(0, 3).join(", ") : "";
}

function textOf(result: ToolResult | undefined): string {
  if (!result) return "";
  return result.content
    .map((part) => part.type === "text" ? part.text : `[image ${part.mediaType}]`)
    .join("\n");
}

export function ToolCard({ call }: { call: ToolCall }) {
  const progress = useStore((s) => s.toolProgress[call.toolCallId]);
  const running = !call.result;
  const failed = call.result?.isError === true;

  /**
   * A card is open only while its approval is pending — you cannot sensibly
   * approve what you cannot see. Everything else, including a failure, stays
   * collapsed until asked for: a thread of open cards is a thread you scroll
   * past rather than read.
   */
  const awaitingApproval = useStore((s) =>
    s.permissions.some((request) => request.toolCallId === call.toolCallId)
  );

  const [open, setOpen] = useState(false);

  useEffect(() => {
    const toggle = () => setOpen((value) => !value);
    globalThis.addEventListener("cobble:toggle-tools", toggle);
    return () => globalThis.removeEventListener("cobble:toggle-tools", toggle);
  }, []);

  const expanded = open || awaitingApproval;

  const detail = call.result?.detail as { diff?: string } | undefined;
  const images = call.result?.content.filter((c) => c.type === "image") ?? [];

  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--r-2)",
        background: "var(--surface)",
        margin: "var(--sp-1) 0",
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      <button
        type="button"
        className="row"
        data-tool={call.toolName}
        aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}
        style={{
          width: "100%",
          padding: "var(--sp-1) var(--sp-2)",
          textAlign: "left",
          fontSize: "var(--fs-1)",
        }}
      >
        <span
          aria-hidden
          style={{
            width: 14,
            color: failed ? "var(--danger)" : running ? "var(--text-3)" : "var(--text-3)",
          }}
        >
          {running ? <Spinner /> : failed ? "✕" : "✓"}
        </span>
        <span style={{ fontWeight: 500 }}>{call.toolName}</span>
        <span className="dim" style={{ flex: 1, minWidth: 0, ...ellipsis }}>
          {running && progress ? progress : summarize(call)}
        </span>
        {call.durationMs !== undefined && (
          <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
            {Math.round(call.durationMs)}ms
          </span>
        )}
        <span className="dim" aria-hidden>{expanded ? "⌄" : "›"}</span>
      </button>

      {expanded && (
        <div
          style={{
            borderTop: "1px solid var(--border)",
            padding: "var(--sp-2)",
            display: "grid",
            gap: "var(--sp-2)",
          }}
        >
          <Section label="Arguments">
            <pre style={preStyle}>{JSON.stringify(call.args ?? {}, null, 2)}</pre>
          </Section>

          {detail?.diff && (
            <Section label="Changes">
              <DiffView diff={detail.diff} />
            </Section>
          )}

          {call.result && !detail?.diff && (
            <Section label={failed ? "Error" : "Result"}>
              <pre style={{ ...preStyle, color: failed ? "var(--danger)" : undefined }}>
                {textOf(call.result) || "(no output)"}
              </pre>
            </Section>
          )}

          {images.map((image, index) => (
            <img
              key={index}
              src={`data:${(image as { mediaType: string }).mediaType};base64,${
                (image as { data: string }).data
              }`}
              alt="Tool result"
              style={{ maxWidth: "100%", borderRadius: "var(--r-1)" }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Parallel calls in one step are grouped under a quiet header (§12.2). */
export function ToolGroup({ calls }: { calls: ToolCall[] }) {
  if (calls.length === 0) return null;
  if (calls.length === 1) return <ToolCard call={calls[0]!} />;

  return (
    <div>
      <div className="dim" style={{ fontSize: "var(--fs-0)", padding: "var(--sp-1) 2px" }}>
        {calls.length} tools
      </div>
      {calls.map((call) => <ToolCard key={call.toolCallId} call={call} />)}
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="dim" style={{ fontSize: "var(--fs-0)", marginBottom: 2 }}>{label}</div>
      {children}
    </div>
  );
}

function Spinner() {
  return (
    <span
      style={{
        display: "inline-block",
        width: 8,
        height: 8,
        border: "1.5px solid var(--border-strong)",
        borderTopColor: "var(--accent)",
        borderRadius: "50%",
        animation: "cobble-spin 700ms linear infinite",
      }}
    />
  );
}

const preStyle: React.CSSProperties = {
  margin: 0,
  padding: "var(--sp-2)",
  background: "var(--surface-2)",
  borderRadius: "var(--r-1)",
  fontSize: "var(--fs-1)",
  overflowX: "auto",
  whiteSpace: "pre-wrap",
  // `break-word` still refuses to split a single enormous token; `anywhere`
  // does, which is what keeps a base64 blob inside the card.
  overflowWrap: "anywhere",
  maxHeight: 320,
  overflowY: "auto",
};

const ellipsis: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
