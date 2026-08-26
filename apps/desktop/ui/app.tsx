/**
 * App shell (PLAN.md §11.3, §12.5).
 *
 * Left sidebar (sessions, profile switcher, settings), main column (thread and
 * composer), right rail hidden by default.
 */

import { useEffect } from "react";
import { useStore } from "./lib/store.ts";
import { Sidebar } from "./components/sidebar/Sidebar.tsx";
import { Thread } from "./components/thread/Thread.tsx";
import { ThreadHeader } from "./components/thread/ThreadHeader.tsx";
import { Composer } from "./components/composer/Composer.tsx";
import { StatusFooter } from "./components/sidebar/StatusFooter.tsx";
import { Rail } from "./components/rail/Rail.tsx";
import { Overlays } from "./components/settings/Overlays.tsx";
import { Notes } from "./components/Notes.tsx";
import { useKeymap } from "./components/keymap.ts";
import { Mark } from "./components/Mark.tsx";
import { ICON } from "./components/ui.tsx";
import { FileSearch, Lightbulb, PenLine, Terminal } from "lucide-react";

export function App() {
  const boot = useStore((s) => s.boot);
  const rail = useStore((s) => s.rail);
  const activeSessionId = useStore((s) => s.activeSessionId);

  useEffect(() => {
    void boot();
  }, [boot]);

  useKeymap();

  return (
    <div className="app-shell" data-rail={rail !== null}>
      <Sidebar />

      <main className="main">
        {activeSessionId
          ? (
            <>
              <ThreadHeader />
              <Thread />
              <Composer />
            </>
          )
          : <EmptyState />}
        <StatusFooter />
      </main>

      {rail !== null && <Rail />}

      <Notes />
      <Overlays />
    </div>
  );
}

/**
 * The first screen. An empty canvas reads as unfinished, so this one names the
 * product, says what to do next, and offers four concrete openings — each of
 * which starts a session with that prompt already sent.
 */
function EmptyState() {
  const newSession = useStore((s) => s.newSession);
  const defaultProfile = useStore((s) => s.defaultProfile);
  const profiles = useStore((s) => s.profiles);
  const send = useStore((s) => s.send);

  const profile = profiles.find((p) => p.name === defaultProfile);

  const start = async (prompt?: string) => {
    await newSession(defaultProfile);
    if (prompt) send([{ type: "text", text: prompt }]);
  };

  return (
    <div
      style={{
        flex: 1,
        display: "grid",
        placeContent: "center",
        padding: "var(--sp-6)",
        minHeight: 0,
        overflowY: "auto",
      }}
    >
      <div style={{ display: "grid", gap: "var(--sp-5)", justifyItems: "center", maxWidth: 640 }}>
        <Mark size={44} />

        <div style={{ display: "grid", gap: 6, justifyItems: "center", textAlign: "center" }}>
          <h1 style={{ margin: 0, fontSize: "var(--fs-5)", fontWeight: 600, letterSpacing: -0.4 }}>
            What are we working on?
          </h1>
          <p className="muted" style={{ margin: 0, fontSize: "var(--fs-2)" }}>
            {profile?.description ?? "Start a session, or pick one below."}
          </p>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
            gap: "var(--sp-2)",
            width: "100%",
          }}
        >
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion.title}
              type="button"
              className="card"
              onClick={() => void start(suggestion.prompt)}
              style={{
                display: "grid",
                gap: 3,
                padding: "var(--sp-3)",
                textAlign: "left",
                transition: "border-color var(--ease), transform var(--ease)",
              }}
              onMouseEnter={(event) => {
                event.currentTarget.style.borderColor = "var(--border-strong)";
                event.currentTarget.style.transform = "translateY(-1px)";
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.borderColor = "var(--border)";
                event.currentTarget.style.transform = "none";
              }}
            >
              <span className="row" style={{ gap: 6, color: "var(--accent)" }}>
                <suggestion.icon {...ICON} aria-hidden />
                <span style={{ fontSize: "var(--fs-2)", fontWeight: 500, color: "var(--text)" }}>
                  {suggestion.title}
                </span>
              </span>
              <span className="muted" style={{ fontSize: "var(--fs-1)" }}>
                {suggestion.hint}
              </span>
            </button>
          ))}
        </div>

        <div className="row dim" style={{ gap: "var(--sp-2)", fontSize: "var(--fs-0)" }}>
          <span>Start a blank session with</span>
          <kbd className="kbd">⌘N</kbd>
          <span>·</span>
          <span>Slash commands with</span>
          <kbd className="kbd">/</kbd>
        </div>
      </div>
    </div>
  );
}

const SUGGESTIONS = [
  {
    icon: FileSearch,
    title: "Explain this code",
    hint: "Point it at a file and ask how it works",
    prompt: "Read the files in this directory and explain how this project is put together.",
  },
  {
    icon: Terminal,
    title: "Run something",
    hint: "Shell commands, with approval",
    prompt: "What is in my working directory? Summarise what kind of project this is.",
  },
  {
    icon: PenLine,
    title: "Draft a document",
    hint: "Notes, specs, release notes",
    prompt: "Help me draft a short document. Ask me what it is for first.",
  },
  {
    icon: Lightbulb,
    title: "Think it through",
    hint: "Open-ended, no tools needed",
    prompt: "I want to think through a decision. Ask me what it is, then help me weigh it.",
  },
] as const;
