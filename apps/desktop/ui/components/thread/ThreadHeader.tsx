/**
 * Thread header (PLAN.md §12.2, §12.5).
 *
 * The content column needs a top edge, or the first message floats against the
 * window chrome and the surface reads as unfinished. It names the session, says
 * which profile is answering, and keeps only the actions that belong to the
 * session itself. Compaction lives on the footer's context gauge, where the
 * number that prompts it is; expanding tool cards is ⌘E.
 */

import { useEffect, useRef, useState } from "react";
import { PanelRight, Pencil, Trash2 } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useActiveSession, useStore } from "../../lib/store.ts";
import { ellipsis, ICON, ICON_SM, useCloseOnOutside } from "../ui.tsx";
import { ProfileGlyph } from "../sidebar/Sidebar.tsx";

export function ThreadHeader() {
  const session = useActiveSession();
  const profiles = useStore((s) => s.profiles);
  const deleteSession = useStore((s) => s.deleteSession);
  const setRail = useStore((s) => s.setRail);
  const rail = useStore((s) => s.rail);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const titleRoot = useRef<HTMLDivElement>(null);

  useCloseOnOutside(titleRoot, editing, () => setEditing(false));

  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  if (!session) return null;

  const profile = profiles.find((p) => p.name === session.profile);

  const commit = () => {
    const title = draft.trim();
    setEditing(false);
    if (!title || title === session.title) return;
    void api.renameSession(session.id, title)
      .then(() => useStore.getState().refresh("sessions"));
  };

  return (
    <header
      className="row"
      style={{
        padding: "var(--sp-2) var(--sp-3) var(--sp-2) var(--sp-4)",
        borderBottom: "1px solid var(--border)",
        gap: "var(--sp-2)",
        minHeight: 44,
        background: "var(--surface)",
      }}
    >
      <div ref={titleRoot} style={{ flex: 1, minWidth: 0 }}>
        {editing
          ? (
            <input
              ref={input}
              className="input"
              value={draft}
              aria-label="Session title"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") commit();
                if (event.key === "Escape") setEditing(false);
              }}
              onBlur={commit}
              style={{ fontSize: "var(--fs-2)", fontWeight: 500, maxWidth: 420 }}
            />
          )
          : (
            <button
              type="button"
              className="row hover-parent"
              title="Rename session"
              onClick={() => {
                setDraft(session.title);
                setEditing(true);
              }}
              style={{
                gap: 6,
                maxWidth: "100%",
                padding: "2px 6px",
                marginLeft: -6,
                borderRadius: "var(--r-1)",
              }}
            >
              <span
                style={{
                  fontSize: "var(--fs-2)",
                  fontWeight: 600,
                  letterSpacing: -0.1,
                  ...ellipsis,
                }}
              >
                {session.title}
              </span>
              <Pencil {...ICON_SM} className="dim hover-reveal" aria-hidden />
            </button>
          )}
      </div>

      {
        /* A label, not a control: a session's agent is fixed when it is created
          and nothing can change it afterwards, so offering a click would promise
          something the app cannot do. */
      }
      <span className="chip" title={`Answered by the ${session.profile} agent`}>
        <ProfileGlyph
          icon={profile?.icon}
          color={profile?.color ?? "var(--accent)"}
          size={12}
        />
        {session.profile}
      </span>

      <span aria-hidden style={{ width: 1, height: 16, background: "var(--border)" }} />

      <button
        type="button"
        className="icon-btn"
        aria-label="Delete session"
        title="Delete this session"
        onClick={() => {
          if (confirm(`Delete "${session.title}"? Its transcript is removed from disk.`)) {
            void deleteSession(session.id);
          }
        }}
      >
        <Trash2 {...ICON} aria-hidden />
      </button>

      <button
        type="button"
        className="icon-btn"
        aria-label="Toggle side panel"
        title="Side panel"
        aria-pressed={rail !== null}
        onClick={() => setRail(rail === null ? "skills" : null)}
      >
        <PanelRight {...ICON} aria-hidden />
      </button>
    </header>
  );
}
