/**
 * Ask and permission cards (PLAN.md §12.2).
 *
 * Both are answerable with the mouse alone — that is the point of the ask card
 * for non-technical users, and the point of the permission card for everyone.
 */

import { useState } from "react";
import type { AskAnswer, AskRequest, PendingPermission } from "../../lib/types.ts";
import { useStore } from "../../lib/store.ts";

const card: React.CSSProperties = {
  border: "1px solid var(--border-strong)",
  borderRadius: "var(--r-3)",
  background: "var(--surface)",
  padding: "var(--sp-3)",
  margin: "var(--sp-3) 0",
  display: "grid",
  gap: "var(--sp-3)",
};

// ── Ask ───────────────────────────────────────────────────────────────────────

type Selections = Record<string, { selected: string[]; text: string; other: boolean }>;

export function AskCard(
  { askId, request, frozen }: { askId: string; request: AskRequest; frozen?: AskAnswer },
) {
  const answer = useStore((s) => s.answerAsk);
  const [state, setState] = useState<Selections>(() =>
    Object.fromEntries(
      request.questions.map((q) => [q.id, { selected: [], text: "", other: false }]),
    )
  );

  const submit = () => {
    const answers: AskAnswer["answers"] = {};
    for (const question of request.questions) {
      const entry = state[question.id];
      if (!entry) continue;
      answers[question.id] = {
        selected: entry.selected.length ? entry.selected : undefined,
        text: entry.text || undefined,
      };
    }
    answer(askId, { answers });
  };

  const ready = request.questions.every((question) => {
    const entry = state[question.id];
    if (!entry) return false;
    if (question.kind === "text") return entry.text.trim() !== "";
    return entry.selected.length > 0 || entry.text.trim() !== "";
  });

  return (
    <div style={card} role="group" aria-label="Question">
      {request.questions.map((question) => {
        const entry = state[question.id] ?? { selected: [], text: "", other: false };
        const multi = question.kind === "multiselect";
        const options = question.kind === "confirm"
          ? [{ label: "Yes" }, { label: "No" }]
          : question.options ?? [];

        const given = frozen?.answers[question.id];

        return (
          <div key={question.id} style={{ display: "grid", gap: "var(--sp-2)" }}>
            <div className="row">
              {question.header && <span className="chip">{question.header}</span>}
              <span style={{ fontWeight: 500 }}>{question.question}</span>
            </div>

            {question.kind === "text"
              ? (
                <input
                  type="text"
                  disabled={Boolean(frozen)}
                  value={given?.text ?? entry.text}
                  onChange={(e) =>
                    setState((s) => ({
                      ...s,
                      [question.id]: { ...entry, text: e.target.value },
                    }))}
                  style={inputStyle}
                />
              )
              : (
                <div style={{ display: "grid", gap: "var(--sp-1)" }}>
                  {options.map((option) => {
                    const chosen = frozen
                      ? given?.selected?.includes(option.label) === true
                      : entry.selected.includes(option.label);
                    return (
                      <label
                        key={option.label}
                        style={{
                          ...optionStyle,
                          borderColor: chosen ? "var(--accent)" : "var(--border)",
                          background: chosen ? "var(--accent-soft)" : "var(--surface)",
                          cursor: frozen ? "default" : "pointer",
                        }}
                      >
                        <input
                          type={multi ? "checkbox" : "radio"}
                          name={question.id}
                          disabled={Boolean(frozen)}
                          checked={chosen}
                          onChange={() =>
                            setState((s) => ({
                              ...s,
                              [question.id]: {
                                ...entry,
                                other: false,
                                selected: multi
                                  ? entry.selected.includes(option.label)
                                    ? entry.selected.filter((l) => l !== option.label)
                                    : [...entry.selected, option.label]
                                  : [option.label],
                              },
                            }))}
                        />
                        <span style={{ display: "grid", gap: 1 }}>
                          <span>{option.label}</span>
                          {option.description && (
                            <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
                              {option.description}
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })}

                  {question.allowOther && !frozen && (
                    <label style={{ ...optionStyle, borderColor: "var(--border)" }}>
                      <input
                        type={multi ? "checkbox" : "radio"}
                        name={question.id}
                        checked={entry.other}
                        onChange={() =>
                          setState((s) => ({
                            ...s,
                            [question.id]: { ...entry, other: !entry.other, selected: [] },
                          }))}
                      />
                      <span style={{ display: "grid", gap: 2, flex: 1 }}>
                        <span>Other…</span>
                        {entry.other && (
                          <input
                            type="text"
                            autoFocus
                            value={entry.text}
                            onChange={(e) =>
                              setState((s) => ({
                                ...s,
                                [question.id]: { ...entry, text: e.target.value },
                              }))}
                            style={inputStyle}
                          />
                        )}
                      </span>
                    </label>
                  )}
                </div>
              )}
          </div>
        );
      })}

      {!frozen && (
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            data-variant="primary"
            disabled={!ready}
            onClick={submit}
          >
            Confirm
          </button>
        </div>
      )}
    </div>
  );
}

// ── Permission ────────────────────────────────────────────────────────────────

export function PermissionCard({ request }: { request: PendingPermission }) {
  const answer = useStore((s) => s.answerPermission);
  const [showDetail, setShowDetail] = useState(false);

  return (
    <div
      style={{ ...card, borderColor: "var(--accent)" }}
      role="group"
      aria-label="Permission request"
      onKeyDown={(event) => {
        if (event.key === "Enter") answer(request.permId, "allow-once");
        if (event.key === "Escape") answer(request.permId, "deny");
      }}
    >
      <div style={{ display: "grid", gap: "var(--sp-1)" }}>
        <div className="dim" style={{ fontSize: "var(--fs-0)" }}>Permission</div>
        <div style={{ fontWeight: 500 }}>{request.summary}</div>
        <button
          type="button"
          className="dim"
          style={{ fontSize: "var(--fs-0)", justifySelf: "start" }}
          onClick={() => setShowDetail((v) => !v)}
        >
          {showDetail ? "Hide detail" : "Show detail"}
        </button>
        {showDetail && (
          <pre
            style={{
              margin: 0,
              padding: "var(--sp-2)",
              background: "var(--surface-2)",
              borderRadius: "var(--r-1)",
              fontSize: "var(--fs-1)",
              overflowX: "auto",
            }}
          >
            {request.toolName}
          </pre>
        )}
      </div>

      <div className="row" style={{ justifyContent: "flex-end", gap: "var(--sp-2)" }}>
        <button
          type="button"
          className="btn"
          data-variant="danger"
          onClick={() => answer(request.permId, "deny")}
        >
          Deny
        </button>
        <button
          type="button"
          className="btn"
          title={request.alwaysCaption}
          onClick={() => answer(request.permId, "allow-always")}
        >
          Always allow
          <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
            {request.alwaysCaption}
          </span>
        </button>
        <button
          type="button"
          className="btn"
          data-variant="primary"
          autoFocus
          onClick={() => answer(request.permId, "allow-once")}
        >
          Allow once
        </button>
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  padding: "var(--sp-1) var(--sp-2)",
  border: "1px solid var(--border)",
  borderRadius: "var(--r-1)",
  background: "var(--bg)",
  fontSize: "var(--fs-2)",
  width: "100%",
};

const optionStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: "var(--sp-2)",
  padding: "var(--sp-2)",
  border: "1px solid var(--border)",
  borderRadius: "var(--r-2)",
  transition: "background var(--ease)",
};

// ── Error ─────────────────────────────────────────────────────────────────────

/**
 * A failed turn (PLAN.md §16: fact + action).
 *
 * The provider's own sentence is a log line — accurate, and no help. This states
 * what happened and offers the one thing that fixes it, with the raw detail
 * available but out of the way.
 */
export function ErrorCard({ text, code }: { text: string; code?: string }) {
  const setOverlay = useStore((s) => s.setOverlay);
  const runCommand = useStore((s) => s.runCommand);
  const action = ACTIONS[code ?? ""];

  return (
    <div
      role="alert"
      style={{
        ...card,
        borderColor: "var(--danger)",
        background: "var(--danger-soft)",
        gap: "var(--sp-2)",
        padding: "var(--sp-2) var(--sp-3)",
      }}
    >
      <div className="row" style={{ gap: "var(--sp-2)", alignItems: "flex-start" }}>
        <span
          aria-hidden
          style={{
            color: "var(--danger)",
            fontWeight: 600,
            fontSize: "var(--fs-1)",
            lineHeight: "20px",
            flex: "none",
          }}
        >
          !
        </span>
        <span style={{ flex: 1, minWidth: 0, fontSize: "var(--fs-2)", lineHeight: "20px" }}>
          {text}
        </span>
        {action && (
          <button
            type="button"
            className="btn"
            onClick={() =>
              action.run === "settings" ? setOverlay({ kind: "settings" }) : runCommand(action.run)}
            style={{ flex: "none" }}
          >
            {action.label}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Which error codes have a one-click fix. `run` is either the settings overlay
 * or a slash command — a rate limit has no button because waiting is the fix,
 * and offering one would be theatre.
 */
const ACTIONS: Record<string, { label: string; run: "settings" | `/${string}` }> = {
  E_AUTH: { label: "Open settings", run: "settings" },
  E_CONTEXT_LENGTH: { label: "Compact", run: "/compact" },
};
