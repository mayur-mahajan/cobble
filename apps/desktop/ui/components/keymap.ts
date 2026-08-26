/**
 * Keyboard map (PLAN.md §12.5).
 *
 * A tiny registry rather than scattered listeners, so `⌘/` can render the list
 * from the same source that binds the keys.
 */

import { useEffect } from "react";
import { useStore } from "../lib/store.ts";

export interface Binding {
  /** Display form, e.g. "⌘N". */
  keys: string;
  description: string;
  /** Matcher against the event. */
  match: (event: KeyboardEvent) => boolean;
  run: () => void;
  /** Allowed while a text field has focus (Esc, ⌘K). */
  whileTyping?: boolean;
}

const mod = (event: KeyboardEvent) => event.metaKey || event.ctrlKey;

/**
 * The bindings read the store when a key is pressed rather than subscribing to
 * it. Subscribing would re-render the whole shell on every store change, and
 * rebuild this array each time — which is how a render loop starts.
 */
export function bindings(): Binding[] {
  const store = useStore.getState();

  return [
    {
      keys: "⌘N",
      description: "New session",
      match: (e) => mod(e) && e.key.toLowerCase() === "n",
      run: () => void store.newSession(store.defaultProfile),
    },
    {
      keys: "⌘K",
      description: "Command palette",
      whileTyping: true,
      match: (e) => mod(e) && e.key.toLowerCase() === "k",
      run: () => {
        globalThis.dispatchEvent(new CustomEvent("cobble:palette"));
      },
    },
    {
      keys: "⌘,",
      description: "Settings",
      whileTyping: true,
      match: (e) => mod(e) && e.key === ",",
      run: () => store.setOverlay({ kind: "settings" }),
    },
    {
      keys: "Esc",
      description: "Stop the current turn",
      whileTyping: true,
      match: (e) => e.key === "Escape",
      run: () => {
        if (store.overlay) store.setOverlay(null);
        else store.abort();
      },
    },
    {
      keys: "⌘E",
      description: "Expand or collapse tool cards",
      match: (e) => mod(e) && e.key.toLowerCase() === "e",
      run: () => {
        globalThis.dispatchEvent(new CustomEvent("cobble:toggle-tools"));
      },
    },
    {
      keys: "⌘/",
      description: "Keyboard shortcuts",
      whileTyping: true,
      match: (e) => mod(e) && e.key === "/",
      run: () => {
        globalThis.dispatchEvent(new CustomEvent("cobble:shortcuts"));
      },
    },
    ...Array.from({ length: 9 }, (_, i) => ({
      keys: `⌘${i + 1}`,
      description: `Session ${i + 1}`,
      match: (e: KeyboardEvent) => mod(e) && e.key === String(i + 1),
      run: () => {
        const session = store.sessions[i];
        if (session) void store.openSession(session.id);
      },
    })),
  ];
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
}

export function useKeymap(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = isTyping(event.target);
      // Rebuilt per keypress, so it always sees current state.
      for (const binding of bindings()) {
        if (typing && !binding.whileTyping) continue;
        if (!binding.match(event)) continue;
        event.preventDefault();
        binding.run();
        return;
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);
}
