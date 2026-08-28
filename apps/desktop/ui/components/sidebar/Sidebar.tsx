/**
 * Sidebar (PLAN.md §12.5): sessions, profile switcher, rail toggles, settings.
 *
 * Sessions are grouped by recency, because a flat list of forty rows is a list
 * you scan rather than read. Row controls stay hidden until the row is pointed
 * at, so the resting state is quiet.
 */

import { useMemo, useRef, useState } from "react";
import {
  Blocks,
  CalendarClock,
  ChevronsUpDown,
  Cog,
  Pencil,
  Plug,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useStore } from "../../lib/store.ts";
import { api } from "../../lib/api.ts";
import type { RailPanel } from "../../lib/store.ts";
import { ellipsis, ICON, ICON_SM, Popover } from "../ui.tsx";
import { Mark } from "../Mark.tsx";
import { profileIcon } from "../icons.ts";

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const openSession = useStore((s) => s.openSession);
  const newSession = useStore((s) => s.newSession);
  const deleteSession = useStore((s) => s.deleteSession);
  const profiles = useStore((s) => s.profiles);
  const defaultProfile = useStore((s) => s.defaultProfile);
  const setOverlay = useStore((s) => s.setOverlay);
  const setRail = useStore((s) => s.setRail);
  const rail = useStore((s) => s.rail);

  const [filter, setFilter] = useState("");
  const [profileMenu, setProfileMenu] = useState(false);
  const [menuFor, setMenuFor] = useState<string | undefined>();
  const profileAnchor = useRef<HTMLButtonElement>(null);
  const rowMenuAnchor = useRef<HTMLButtonElement>(null);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return sessions;
    return sessions.filter((s) => s.title.toLowerCase().includes(needle));
  }, [sessions, filter]);

  const groups = useMemo(() => groupByRecency(visible), [visible]);
  const current = profiles.find((p) => p.name === defaultProfile);

  return (
    <aside className="sidebar">
      {/* Product identity, then the profile it is currently wearing. */}
      <div style={{ padding: "var(--sp-3) var(--sp-3) var(--sp-2)" }}>
        <div className="row" style={{ gap: "var(--sp-2)", padding: "0 var(--sp-1)" }}>
          <Mark size={22} />
          <span style={{ fontWeight: 600, fontSize: "var(--fs-3)", letterSpacing: -0.2 }}>
            Cobble
          </span>
        </div>

        <div className="row" style={{ marginTop: "var(--sp-2)", gap: 6 }}>
          <button
            ref={profileAnchor}
            type="button"
            className="row"
            aria-haspopup="menu"
            aria-expanded={profileMenu}
            onClick={() => setProfileMenu((v) => !v)}
            style={{
              flex: 1,
              minWidth: 0,
              textAlign: "left",
              padding: "5px var(--sp-2)",
              borderRadius: "var(--r-2)",
              border: "1px solid var(--border)",
              background: "var(--surface)",
              fontSize: "var(--fs-1)",
            }}
          >
            <ProfileGlyph
              icon={current?.icon}
              color={current?.color ?? "var(--accent)"}
              size={14}
            />
            <span style={{ fontWeight: 500, flex: 1, ...ellipsis }}>
              {current?.name ?? "general"}
            </span>
            <ChevronsUpDown {...ICON_SM} className="dim" aria-hidden />
          </button>

          <button
            type="button"
            className="icon-btn"
            aria-label="New session"
            title="New session · ⌘N"
            onClick={() => void newSession(defaultProfile)}
            style={{
              border: "1px solid var(--border)",
              background: "var(--surface)",
              height: 28,
            }}
          >
            <Plus {...ICON} aria-hidden />
          </button>

          <Popover
            anchor={profileAnchor}
            open={profileMenu}
            onClose={() => setProfileMenu(false)}
          >
            {profiles.map((profile) => (
              <button
                key={profile.name}
                type="button"
                role="menuitem"
                className="menu-item"
                data-active={profile.name === defaultProfile}
                onClick={() => {
                  setProfileMenu(false);
                  void api.saveSettings({ defaultProfile: profile.name })
                    .then(() => useStore.getState().refresh("settings"));
                }}
              >
                <ProfileGlyph icon={profile.icon} color={profile.color} size={14} />
                <span style={{ fontWeight: 500 }}>{profile.name}</span>
                <span className="dim" style={{ flex: 1, minWidth: 0, ...ellipsis }}>
                  {profile.description}
                </span>
              </button>
            ))}
            <div style={{ height: 1, background: "var(--border)", margin: "var(--sp-1) 0" }} />
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setProfileMenu(false);
                setOverlay({ kind: "agents" });
              }}
            >
              <Cog {...ICON_SM} aria-hidden />
              Manage agents…
            </button>
          </Popover>
        </div>
      </div>

      {/* Search. New sessions start from the + beside the agent above. */}
      <div style={{ padding: "0 var(--sp-3)" }}>
        <div style={{ position: "relative" }}>
          <Search
            {...ICON_SM}
            className="dim"
            aria-hidden
            style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)" }}
          />
          <input
            type="search"
            className="input"
            value={filter}
            placeholder="Search sessions"
            aria-label="Search sessions"
            onChange={(event) => setFilter(event.target.value)}
            style={{ paddingLeft: 26, background: "var(--surface)" }}
          />
        </div>
      </div>

      <div
        style={{
          flex: 1,
          overflowY: "auto",
          minHeight: 0,
          padding: "var(--sp-3) var(--sp-2) var(--sp-2)",
        }}
      >
        {visible.length === 0 && (
          <div className="empty" style={{ padding: "var(--sp-5) var(--sp-3)" }}>
            {filter ? "Nothing matches" : "No sessions yet"}
          </div>
        )}

        {groups.map((group) => (
          <div key={group.label} style={{ marginBottom: "var(--sp-3)" }}>
            <div className="label" style={{ padding: "0 var(--sp-2) 4px" }}>{group.label}</div>

            {group.sessions.map((session) => {
              const profile = profiles.find((p) => p.name === session.profile);
              const active = session.id === activeSessionId;
              return (
                <div
                  key={session.id}
                  className="hover-parent"
                  style={{ position: "relative" }}
                  onMouseLeave={() => setMenuFor((id) => (id === session.id ? undefined : id))}
                >
                  <button
                    type="button"
                    data-session-id={session.id}
                    onClick={() => void openSession(session.id)}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      padding: "6px var(--sp-2)",
                      paddingRight: 26,
                      borderRadius: "var(--r-2)",
                      display: "grid",
                      gap: 1,
                      background: active ? "var(--surface)" : "transparent",
                      boxShadow: active ? "var(--shadow-1)" : "none",
                      border: `1px solid ${active ? "var(--border)" : "transparent"}`,
                      transition: "background var(--ease)",
                    }}
                    onMouseEnter={(event) => {
                      if (!active) event.currentTarget.style.background = "var(--surface-2)";
                    }}
                    onMouseOut={(event) => {
                      if (!active) event.currentTarget.style.background = "transparent";
                    }}
                  >
                    <span
                      style={{
                        fontSize: "var(--fs-1)",
                        fontWeight: active ? 500 : 400,
                        color: active ? "var(--text)" : "var(--text-2)",
                        ...ellipsis,
                      }}
                    >
                      {session.title}
                    </span>
                    <span className="row dim" style={{ fontSize: "var(--fs-0)", gap: 4 }}>
                      <ProfileGlyph
                        icon={profile?.icon}
                        color={profile?.color ?? "var(--text-3)"}
                        size={11}
                      />
                      <span style={{ ...ellipsis }}>{session.profile}</span>
                      <span>·</span>
                      <span>{relativeTime(session.updatedAt)}</span>
                      {session.cost.total > 0 && (
                        <>
                          <span>·</span>
                          <span>${session.cost.total.toFixed(2)}</span>
                        </>
                      )}
                    </span>
                  </button>

                  <button
                    ref={menuFor === session.id ? rowMenuAnchor : undefined}
                    type="button"
                    aria-label="Session actions"
                    className="icon-btn hover-reveal"
                    onClick={() => setMenuFor(session.id)}
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 20,
                      height: 20,
                      opacity: menuFor === session.id ? 1 : undefined,
                    }}
                  >
                    <span aria-hidden style={{ fontSize: 13, lineHeight: 1 }}>⋯</span>
                  </button>

                  <Popover
                    anchor={rowMenuAnchor}
                    open={menuFor === session.id}
                    onClose={() => setMenuFor(undefined)}
                    align="end"
                    minWidth={150}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        const title = prompt("Rename session", session.title);
                        if (title) {
                          void api.renameSession(session.id, title)
                            .then(() => useStore.getState().refresh("sessions"));
                        }
                        setMenuFor(undefined);
                      }}
                    >
                      <Pencil {...ICON_SM} aria-hidden />
                      Rename
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      data-danger="true"
                      onClick={() => {
                        setMenuFor(undefined);
                        void deleteSession(session.id);
                      }}
                    >
                      <Trash2 {...ICON_SM} aria-hidden />
                      Delete
                    </button>
                  </Popover>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* Rail toggles + settings */}
      <div
        className="row"
        style={{
          borderTop: "1px solid var(--border)",
          padding: "var(--sp-2)",
          gap: 2,
        }}
      >
        {RAILS.map((entry) => (
          <button
            key={entry.panel}
            type="button"
            className="icon-btn"
            aria-label={entry.label}
            title={entry.label}
            aria-pressed={rail === entry.panel}
            onClick={() => setRail(entry.panel)}
          >
            <entry.icon {...ICON} aria-hidden />
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="icon-btn"
          aria-label="Settings"
          title="Settings"
          onClick={() => setOverlay({ kind: "settings" })}
        >
          <Cog {...ICON} aria-hidden />
        </button>
      </div>
    </aside>
  );
}

/**
 * A profile's icon in its own colour, at whatever size the row can spare.
 * Small enough to sit inside a caption line without changing its height.
 */
export function ProfileGlyph(
  { icon, color, size }: { icon?: string; color: string; size: number },
) {
  const Icon = profileIcon(icon);
  return <Icon size={size} strokeWidth={2} aria-hidden style={{ color, flex: "none" }} />;
}

const RAILS: Array<{ panel: RailPanel; label: string; icon: typeof Sparkles }> = [
  { panel: "skills", label: "Skills", icon: Sparkles },
  { panel: "mcp", label: "MCP servers", icon: Plug },
  { panel: "extensions", label: "Extensions", icon: Blocks },
  { panel: "tasks", label: "Scheduled tasks", icon: CalendarClock },
];

interface SessionLike {
  id: string;
  title: string;
  profile: string;
  updatedAt: string;
  cost: { total: number };
}

/** Today / Yesterday / This week / Earlier — the list is scanned, not read. */
export function groupByRecency<T extends { updatedAt: string }>(
  sessions: T[],
): Array<{ label: string; sessions: T[] }> {
  const now = Date.now();
  const day = 86_400_000;
  const buckets: Array<{ label: string; max: number; sessions: T[] }> = [
    { label: "Today", max: day, sessions: [] },
    { label: "Yesterday", max: 2 * day, sessions: [] },
    { label: "This week", max: 7 * day, sessions: [] },
    { label: "Earlier", max: Infinity, sessions: [] },
  ];

  for (const session of sessions) {
    const age = now - new Date(session.updatedAt).getTime();
    const bucket = buckets.find((b) => age < b.max) ?? buckets[buckets.length - 1]!;
    bucket.sessions.push(session);
  }

  return buckets.filter((bucket) => bucket.sessions.length > 0)
    .map(({ label, sessions }) => ({ label, sessions }));
}

export function relativeTime(iso: string): string {
  const delta = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export type { SessionLike };
