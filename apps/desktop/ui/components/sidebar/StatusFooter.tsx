/**
 * Status footer (PLAN.md §12.5).
 *
 * Model, context gauge, spend, connection. Captions are labels, not sentences:
 * "Context 42%", never "Your context is 42% full".
 */

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FolderOpen, Layers } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useActiveSession, useStore } from "../../lib/store.ts";
import type { SessionCost, Usage } from "../../lib/types.ts";
import { ellipsis, ICON_SM, Popover } from "../ui.tsx";

export function StatusFooter() {
  const session = useActiveSession();
  const sessionId = useStore((s) => s.activeSessionId);
  const cost = useStore((s) => (sessionId ? s.costBySession[sessionId] : undefined));
  const wsStatus = useStore((s) => s.wsStatus);
  const runCommand = useStore((s) => s.runCommand);
  const credentials = useStore((s) => s.credentials);
  const [modelMenu, setModelMenu] = useState(false);
  const modelAnchor = useRef<HTMLButtonElement>(null);

  if (!session) return null;

  // A session can be pinned to a model whose provider was never configured — an
  // old session, or a profile default. Saying so is better than a turn that
  // fails on send.
  const modelReachable = credentials.includes(session.model.provider);
  const ratio = cost?.contextRatio ?? 0;
  const gaugeColor = ratio > 0.9 ? "var(--danger)" : ratio > 0.7 ? "var(--warn)" : "var(--accent)";

  return (
    <footer
      className="row"
      style={{
        borderTop: "1px solid var(--border)",
        padding: "5px var(--sp-3) 5px var(--sp-4)",
        fontSize: "var(--fs-0)",
        color: "var(--text-3)",
        gap: "var(--sp-2)",
        background: "var(--surface)",
      }}
    >
      <div>
        <button
          ref={modelAnchor}
          type="button"
          className="row"
          onClick={() => setModelMenu((v) => !v)}
          title={modelReachable
            ? `Model · ${session.model.provider}/${session.model.model}`
            : `${session.model.provider} is not configured · pick another model`}
          aria-haspopup="menu"
          aria-expanded={modelMenu}
          style={{
            gap: 4,
            fontSize: "var(--fs-0)",
            color: modelReachable ? "var(--text-2)" : "var(--warn)",
            padding: "2px 5px",
            borderRadius: "var(--r-1)",
            maxWidth: 220,
          }}
        >
          <span style={{ fontWeight: 500, ...ellipsis }}>{session.model.model}</span>
          <ChevronDown size={11} strokeWidth={2} aria-hidden />
        </button>

        <Popover
          anchor={modelAnchor}
          open={modelMenu}
          onClose={() => setModelMenu(false)}
          minWidth={280}
        >
          <ModelList
            current={`${session.model.provider}/${session.model.model}`}
            onPick={(ref) => {
              setModelMenu(false);
              runCommand(`/model ${ref}`);
            }}
          />
        </Popover>
      </div>

      <Divider />

      <button
        type="button"
        className="row"
        title={`Context ${Math.round(ratio * 100)}% — compact the conversation`}
        onClick={() => runCommand("/compact")}
        style={{
          gap: 5,
          fontSize: "var(--fs-0)",
          color: "var(--text-3)",
          padding: "2px 5px",
          borderRadius: "var(--r-1)",
        }}
      >
        <Layers size={11} strokeWidth={1.75} aria-hidden />
        <span
          aria-hidden
          style={{
            width: 40,
            height: 4,
            borderRadius: "var(--r-full)",
            background: "var(--surface-3)",
            overflow: "hidden",
          }}
        >
          <span
            style={{
              display: "block",
              width: `${Math.max(2, Math.round(ratio * 100))}%`,
              height: "100%",
              borderRadius: "var(--r-full)",
              background: gaugeColor,
              transition: "width var(--ease-slow)",
            }}
          />
        </span>
        <span>{Math.round(ratio * 100)}%</span>
      </button>

      <Divider />

      <SpendButton cost={cost} />

      <span style={{ flex: 1 }} />

      <CwdButton sessionId={session.id} cwd={session.cwd} />

      <Divider />

      <ReadyIndicator wsStatus={wsStatus} />
    </footer>
  );
}

/**
 * The folder this chat's tools read and write.
 *
 * Every session has one, and until now nothing showed it — so "read config.json"
 * could resolve somewhere the person did not expect and there was no way to
 * tell. Click to move it.
 */
function CwdButton({ sessionId, cwd }: { sessionId: string; cwd: string }) {
  const userHome = useStore((s) => s.meta?.userHome ?? "");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(cwd);
  const [error, setError] = useState<string | undefined>();
  const anchor = useRef<HTMLButtonElement>(null);

  const move = (next: string) =>
    api.setSessionCwd(sessionId, next)
      .then(() => {
        setEditing(false);
        setError(undefined);
        return useStore.getState().refresh("sessions");
      })
      .catch((problem) => setError(problem instanceof Error ? problem.message : String(problem)));

  const commit = () => {
    const next = draft.trim();
    if (!next || next === cwd) {
      setEditing(false);
      return;
    }
    void move(next);
  };

  /**
   * The system panel, which knows about favourites, network volumes, and hidden
   * folders. Where there is none — a remote `--server` client, or a Linux box
   * without zenity — the typed-path popover opens instead.
   */
  const browse = async () => {
    try {
      const result = await api.chooseFolder(cwd);
      if (result.path) await move(result.path);
    } catch {
      setDraft(cwd);
      setEditing(true);
    }
  };

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="row"
        title={`Working folder · ${cwd}\nClick to choose another`}
        aria-label="Working folder"
        onClick={() => void browse()}
        style={{
          gap: 5,
          fontSize: "var(--fs-0)",
          color: "var(--text-2)",
          padding: "2px 5px",
          borderRadius: "var(--r-1)",
          maxWidth: 260,
        }}
      >
        <FolderOpen size={11} strokeWidth={1.75} aria-hidden />
        <span style={{ ...ellipsis }}>{shortenPath(cwd, userHome)}</span>
      </button>

      <Popover anchor={anchor} open={editing} onClose={() => setEditing(false)} minWidth={420}>
        <div style={{ display: "grid", gap: 6, padding: "var(--sp-2)" }}>
          <span className="label">Working folder</span>
          <input
            className="input"
            autoFocus
            aria-label="Working folder path"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
            }}
          />
          <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
            Tools in this chat read and write here. Created if it does not exist.
          </span>
          {error && <span style={{ color: "var(--danger)", fontSize: "var(--fs-0)" }}>{error}
          </span>}
          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn"
              data-variant="ghost"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
            <button type="button" className="btn" data-variant="primary" onClick={commit}>
              Move
            </button>
          </div>
        </div>
      </Popover>
    </>
  );
}

/**
 * `/Users/me/src/cobble/apps/desktop` → `~/…/apps/desktop`.
 *
 * The tail is what identifies a folder, so a long path loses its middle rather
 * than its end. CSS truncation would do the opposite.
 */
export function shortenPath(path: string, home: string, keep = 2): string {
  const tilde = home && path === home
    ? "~"
    : home && path.startsWith(`${home}/`)
    ? `~${path.slice(home.length)}`
    : path;

  const segments = tilde.split("/").filter(Boolean);
  const rooted = tilde.startsWith("~");
  // "~", "~/one", "~/one/two" are already short enough to show whole.
  if (segments.length <= keep + (rooted ? 1 : 0)) return tilde;

  const head = rooted ? "~" : "";
  return [head, "…", ...segments.slice(-keep)].filter(Boolean).join("/");
}

/**
 * What the light actually means.
 *
 * It used to report the WebSocket to the local server, which is up whenever the
 * window is — a green light that could never tell anyone anything. The thing a
 * person needs to know is whether a turn can run at all, so the light leads with
 * provider readiness and only mentions the socket when it is the problem.
 */
function ReadyIndicator({ wsStatus }: { wsStatus: string }) {
  const credentials = useStore((s) => s.credentials);
  const setOverlay = useStore((s) => s.setOverlay);

  const state = wsStatus !== "open"
    ? {
      color: wsStatus === "connecting" ? "var(--warn)" : "var(--danger)",
      label: wsStatus === "connecting" ? "Reconnecting" : "Disconnected",
      title: `The app lost its connection to the local server (${wsStatus})`,
      action: false,
    }
    : credentials.length === 0
    ? {
      color: "var(--warn)",
      label: "No provider",
      title: "No API key is configured, so a turn cannot run · open settings",
      action: true,
    }
    : {
      color: "var(--ok)",
      label: "",
      title: `Ready · ${credentials.length} provider${credentials.length === 1 ? "" : "s"}`,
      action: false,
    };

  const dot = (
    <span
      aria-hidden
      style={{
        width: 6,
        height: 6,
        flex: "none",
        borderRadius: "50%",
        background: state.color,
        boxShadow: state.color === "var(--ok)" ? "0 0 0 2px rgb(47 158 98 / 0.18)" : undefined,
      }}
    />
  );

  if (!state.action) {
    return (
      <span className="row" title={state.title} style={{ gap: 5 }}>
        {dot}
        {state.label}
      </span>
    );
  }

  return (
    <button
      type="button"
      className="row"
      title={state.title}
      onClick={() => setOverlay({ kind: "settings" })}
      style={{
        gap: 5,
        fontSize: "var(--fs-0)",
        color: "var(--warn)",
        padding: "2px 5px",
        borderRadius: "var(--r-1)",
      }}
    >
      {dot}
      {state.label}
    </button>
  );
}

/**
 * Session spend, and where it went.
 *
 * The total alone cannot answer "why is this expensive?" — a long cached prompt
 * and a long answer cost very differently — so the breakdown is one click away
 * rather than in a log.
 */
function SpendButton({ cost }: { cost?: SessionCost }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);

  const usage = cost?.usage;
  const spend = cost?.cost;
  const unknown = spend?.costUnknown === true;

  const rows: Array<{ label: string; tokens: number; amount?: number }> = [
    { label: "Input", tokens: usage?.inputTokens ?? 0, amount: spend?.input },
    { label: "Cached input", tokens: usage?.cachedInputTokens ?? 0, amount: spend?.cacheRead },
    { label: "Cache writes", tokens: usage?.cacheWriteTokens ?? 0, amount: spend?.cacheWrite },
    { label: "Output", tokens: usage?.outputTokens ?? 0, amount: spend?.output },
  ].filter((row) => row.tokens > 0 || row.label === "Input" || row.label === "Output");

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label="Session spend"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Spend on this session · click for the token breakdown"
        onClick={() => setOpen((v) => !v)}
        style={{
          fontSize: "var(--fs-0)",
          color: "var(--text-3)",
          fontVariantNumeric: "tabular-nums",
          padding: "2px 5px",
          borderRadius: "var(--r-1)",
        }}
      >
        ${(spend?.total ?? 0).toFixed(4)}
        {unknown ? "+" : ""}
      </button>

      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} minWidth={260}>
        <div style={{ display: "grid", gap: 6, padding: "var(--sp-2)" }}>
          <span className="label">This session</span>

          <div style={{ display: "grid", gap: 3 }}>
            {rows.map((row) => (
              <div
                key={row.label}
                className="row"
                style={{ gap: "var(--sp-2)", fontSize: "var(--fs-1)" }}
              >
                <span style={{ flex: 1 }}>{row.label}</span>
                <span
                  className="dim"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {formatTokens(row.tokens)}
                </span>
                <span
                  style={{
                    width: 68,
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                    color: "var(--text-2)",
                  }}
                >
                  {unknown ? "—" : `$${(row.amount ?? 0).toFixed(4)}`}
                </span>
              </div>
            ))}
          </div>

          <div style={{ height: 1, background: "var(--border)" }} />

          <div className="row" style={{ gap: "var(--sp-2)", fontSize: "var(--fs-1)" }}>
            <span style={{ flex: 1, fontWeight: 500 }}>Total</span>
            <span className="dim" style={{ fontVariantNumeric: "tabular-nums" }}>
              {formatTokens(totalTokens(usage))}
            </span>
            <span
              style={{
                width: 68,
                textAlign: "right",
                fontWeight: 500,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              ${(spend?.total ?? 0).toFixed(4)}
            </span>
          </div>

          {unknown && (
            <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
              This model has no pricing, so the figure is a floor. Add it in Settings → Providers.
            </span>
          )}
        </div>
      </Popover>
    </>
  );
}

/** Every token the session was billed for, cached and written included. */
export function totalTokens(usage?: Usage): number {
  if (!usage) return 0;
  return usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens +
    usage.outputTokens;
}

/**
 * `1.5M`, `12.3k`, `847`.
 *
 * Token counts run to seven digits, and a raw `1483920` is a number nobody
 * reads. One decimal is enough to tell 1.4M from 1.5M and no more than fits.
 */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${(count / 1_000_000_000).toFixed(1)}B`;
}

function Divider() {
  return (
    <span
      aria-hidden
      style={{ width: 1, height: 12, background: "var(--border)", flex: "none" }}
    />
  );
}

function ModelList({ onPick, current }: { onPick: (ref: string) => void; current?: string }) {
  const [models, setModels] = useState<Array<{ ref: string; label: string }>>([]);

  // In an effect, not during render: a render-phase fetch whose result is empty
  // schedules another render, and another, forever.
  useEffect(() => {
    void api.models()
      .then((response) =>
        setModels(
          response.models.map((m) => ({
            ref: `${m.ref.provider}/${m.ref.model}`,
            label: m.displayName,
          })),
        )
      )
      .catch(() => {});
  }, []);

  if (models.length === 0) {
    return <div className="empty" style={{ padding: "var(--sp-2)" }}>No models</div>;
  }

  return (
    <>
      {models.map((model) => (
        <button
          key={model.ref}
          type="button"
          role="menuitem"
          className="menu-item"
          onClick={() => onPick(model.ref)}
        >
          <span style={{ fontWeight: 500 }}>{model.label}</span>
          <span className="dim" style={{ flex: 1, minWidth: 0, ...ellipsis, textAlign: "right" }}>
            {model.ref.split("/")[0]}
          </span>
          {model.ref === current && (
            <Check {...ICON_SM} style={{ color: "var(--accent)", flex: "none" }} aria-hidden />
          )}
        </button>
      ))}
    </>
  );
}
