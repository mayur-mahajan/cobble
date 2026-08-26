/**
 * Transient notices (PLAN.md §16 copy tone).
 *
 * Label-like, never addressing the person: "Anthropic key rejected · Open
 * settings", not "Sorry, we couldn't connect!".
 */

import { useEffect } from "react";
import { useStore } from "../lib/store.ts";

const DISMISS_AFTER_MS = 6000;

export function Notes() {
  const notes = useStore((s) => s.notes);
  const dismiss = useStore((s) => s.dismissNote);

  useEffect(() => {
    if (notes.length === 0) return;
    const timers = notes
      .filter((note) => note.level === "info")
      .map((note) => setTimeout(() => dismiss(note.id), DISMISS_AFTER_MS));
    return () => timers.forEach(clearTimeout);
  }, [notes, dismiss]);

  if (notes.length === 0) return null;

  return (
    <div
      aria-live="polite"
      style={{
        position: "fixed",
        bottom: "var(--sp-4)",
        right: "var(--sp-4)",
        display: "grid",
        gap: "var(--sp-2)",
        maxWidth: 380,
        zIndex: 40,
      }}
    >
      {notes.slice(-4).map((note) => (
        <div
          key={note.id}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "var(--sp-2)",
            padding: "var(--sp-2) var(--sp-3)",
            background: "var(--surface)",
            border: `1px solid ${note.level === "error" ? "var(--danger)" : "var(--border)"}`,
            borderRadius: "var(--r-2)",
            boxShadow: "var(--shadow-2)",
            fontSize: "var(--fs-1)",
          }}
        >
          <span
            style={{
              color: note.level === "error" ? "var(--danger)" : "var(--text-2)",
              whiteSpace: "pre-wrap",
              flex: 1,
              fontFamily: note.text.includes("\n") ? "var(--mono)" : undefined,
            }}
          >
            {note.text}
          </span>
          <button
            type="button"
            aria-label="Dismiss"
            className="dim"
            onClick={() => dismiss(note.id)}
            style={{ lineHeight: 1 }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
