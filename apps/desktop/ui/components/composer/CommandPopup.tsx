/**
 * Slash command popup (PLAN.md §12.3).
 *
 * Fuzzy-filtered list with keyboard navigation and subcommand drill-down: after
 * accepting `/skill`, the list becomes its subcommands with a `skill ›`
 * breadcrumb. Argument completion comes from the server.
 */

import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { useStore } from "../../lib/store.ts";
import type { WireCommandSpec } from "../../lib/types.ts";

export interface PopupItem {
  /** What replaces the current token when accepted. */
  value: string;
  label: string;
  description?: string;
  hint?: string;
  /** Accepting drills in rather than completing the command. */
  drills?: boolean;
}

/** Subsequence match: "sl" matches "session list". */
export function fuzzyMatch(needle: string, haystack: string): boolean {
  if (needle === "") return true;
  const lower = haystack.toLowerCase();
  let index = 0;
  for (const char of needle.toLowerCase()) {
    index = lower.indexOf(char, index);
    if (index === -1) return false;
    index++;
  }
  return true;
}

/** Tokenise the composer's input the way the popup does. */
export function popupTokens(input: string): { tokens: string[]; trailingSpace: boolean } {
  return {
    tokens: input.replace(/^\//, "").split(/\s+/),
    trailingSpace: /\s$/.test(input),
  };
}

interface Props {
  input: string;
  onAccept: (next: string) => void;
  onClose: () => void;
}

export function CommandPopup({ input, onAccept, onClose }: Props) {
  const commands = useStore((s) => s.commands);
  const sessionId = useStore((s) => s.activeSessionId);
  const [cursor, setCursor] = useState(0);
  const [serverCompletions, setServerCompletions] = useState<string[]>([]);

  const { tokens, trailingSpace } = popupTokens(input);

  // Walk into the spec tree as far as the typed tokens go.
  const { spec, path, consumed } = useMemo(
    () => walk(commands, tokens, trailingSpace),
    [commands, input],
  );

  const partial = trailingSpace ? "" : (tokens[tokens.length - 1] ?? "");

  // Argument completion is a server round-trip, debounced.
  useEffect(() => {
    const arg = spec?.args?.[Math.max(0, tokens.length - consumed - 1)];
    if (!spec || !arg?.hasCompletion || !sessionId) {
      setServerCompletions([]);
      return;
    }
    const timer = setTimeout(() => {
      void api.complete(input, sessionId)
        .then((response) => setServerCompletions(response.completions))
        .catch(() => setServerCompletions([]));
    }, 120);
    return () => clearTimeout(timer);
  }, [input, spec, sessionId, consumed, tokens.length]);

  const items = useMemo<PopupItem[]>(() => {
    // Still typing the command name.
    if (!spec) {
      return commands
        .filter((c) => fuzzyMatch(partial, c.name))
        .slice(0, 12)
        .map((c) => ({
          value: `/${c.name}`,
          label: `/${c.name}`,
          description: c.description,
          hint: c.argumentHint,
          drills: (c.subcommands?.length ?? 0) > 0,
        }));
    }

    // Inside a command with subcommands.
    if (spec.subcommands?.length && tokens.length - consumed <= 1) {
      const matches = spec.subcommands.filter((s) => fuzzyMatch(partial, s.name));
      if (matches.length > 0) {
        return matches.map((s) => ({
          value: `/${[...path, s.name].join(" ")}`,
          label: s.name,
          description: s.description,
          hint: s.argumentHint,
          drills: (s.subcommands?.length ?? 0) > 0,
        }));
      }
    }

    // Argument values.
    return serverCompletions.slice(0, 12).map((value) => ({
      value: `/${[...path].join(" ")} ${value}`,
      label: value,
    }));
  }, [spec, commands, partial, path, consumed, tokens.length, serverCompletions]);

  useEffect(() => setCursor(0), [items.length, input]);

  /**
   * What is typed is already a complete command: there is nothing left to
   * choose, so the popup gets out of the way entirely — including its key
   * handling, or Enter would re-accept the same item and the command would
   * never run.
   */
  const exact = items.length === 1 && !items[0]!.drills &&
    items[0]!.value === input.trim();

  useEffect(() => {
    if (exact) onClose();
  }, [exact, onClose]);

  /**
   * The popup consumes the keys it handles and lets everything else through, so
   * the composer never has to mirror "is the popup open?" — a mirror that can
   * drift from what is actually rendered.
   */
  useEffect(() => {
    if (exact || items.length === 0) return;
    const consume = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown") {
        consume(event);
        setCursor((c) => (c + 1) % items.length);
      } else if (event.key === "ArrowUp") {
        consume(event);
        setCursor((c) => (c - 1 + items.length) % items.length);
      } else if (event.key === "Tab" || event.key === "Enter") {
        const item = items[cursor];
        if (!item) return;
        consume(event);
        onAccept(item.drills ? `${item.value} ` : item.value);
      } else if (event.key === "Escape") {
        consume(event);
        onClose();
      }
    };
    globalThis.addEventListener("keydown", onKey, true);
    return () => globalThis.removeEventListener("keydown", onKey, true);
  }, [items, cursor, onAccept, onClose, exact]);

  if (exact || items.length === 0) return null;

  return (
    <div
      role="listbox"
      style={{
        position: "absolute",
        bottom: "calc(100% + var(--sp-1))",
        left: 0,
        right: 0,
        maxHeight: 280,
        overflowY: "auto",
        background: "var(--surface)",
        border: "1px solid var(--border-strong)",
        borderRadius: "var(--r-2)",
        boxShadow: "var(--shadow-2)",
        zIndex: 20,
      }}
    >
      {path.length > 0 && (
        <div
          className="dim"
          style={{
            padding: "var(--sp-1) var(--sp-3)",
            fontSize: "var(--fs-0)",
            borderBottom: "1px solid var(--border)",
          }}
        >
          {path.join(" ")} ›
        </div>
      )}

      {items.map((item, index) => (
        <button
          key={item.value}
          type="button"
          role="option"
          aria-selected={index === cursor}
          onMouseEnter={() => setCursor(index)}
          onClick={() => onAccept(item.drills ? `${item.value} ` : item.value)}
          className="row"
          style={{
            width: "100%",
            textAlign: "left",
            padding: "var(--sp-1) var(--sp-3)",
            background: index === cursor ? "var(--accent-soft)" : "transparent",
            fontSize: "var(--fs-1)",
          }}
        >
          <span style={{ fontWeight: 500 }}>{item.label}</span>
          {item.hint && <span className="dim">{item.hint}</span>}
          {item.description && (
            <span
              className="dim"
              style={{
                flex: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                textAlign: "right",
              }}
            >
              {item.description}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Resolve how deep into the spec tree the typed tokens reach. */
export function walk(
  commands: WireCommandSpec[],
  tokens: string[],
  trailingSpace: boolean,
): { spec?: WireCommandSpec; path: string[]; consumed: number } {
  const head = tokens[0];
  if (!head) return { path: [], consumed: 0 };

  // The command name itself is still being typed.
  if (tokens.length === 1 && !trailingSpace) return { path: [], consumed: 0 };

  let spec = commands.find((c) => c.name === head);
  if (!spec) return { path: [], consumed: 0 };

  const path = [head];
  let consumed = 1;

  while (consumed < tokens.length) {
    const candidate: WireCommandSpec | undefined = spec.subcommands
      ?.find((s) => s.name === tokens[consumed]);
    if (!candidate) break;
    // The last token is only "consumed" if the person moved past it.
    if (consumed === tokens.length - 1 && !trailingSpace) break;
    path.push(candidate.name);
    spec = candidate;
    consumed++;
  }

  return { spec, path, consumed };
}
