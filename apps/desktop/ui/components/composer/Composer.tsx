/**
 * Composer (PLAN.md §12.3, §12.4).
 *
 * Enter sends; while a turn is running Enter **steers** instead, matching the
 * loop's mid-turn injection semantics (§6.2). Esc aborts. Images and large
 * pastes become chips rather than filling the box.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import { useStore } from "../../lib/store.ts";
import { ICON } from "../ui.tsx";
import { isCommandInput } from "./util.ts";
import { CommandPopup } from "./CommandPopup.tsx";
import {
  buildParts,
  type ComposerAttachment,
  droppedUrl,
  isSupportedImage,
  makePaste,
  MAX_IMAGES,
  readImage,
  shouldChipPaste,
} from "./attachments.ts";

/** Circular send/stop button — the composer's only filled control. */
const sendButton: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 28,
  height: 28,
  flex: "none",
  borderRadius: "50%",
  color: "var(--on-accent)",
  transition: "background var(--ease), opacity var(--ease)",
};

export function Composer() {
  const sessionId = useStore((s) => s.activeSessionId);
  const running = useStore((s) => (sessionId ? s.turnState[sessionId] === "running" : false));
  const send = useStore((s) => s.send);
  const steer = useStore((s) => s.steer);
  const runCommand = useStore((s) => s.runCommand);
  const abort = useStore((s) => s.abort);

  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [popupOpen, setPopupOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [stopFlash, setStopFlash] = useState(false);
  const [focused, setFocused] = useState(false);

  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageCount = useRef(0);
  const pasteCount = useRef(0);

  // Auto-grow to a maximum of 40vh.
  useEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, globalThis.innerHeight * 0.4)}px`;
  }, [text]);

  useEffect(() => setPopupOpen(isCommandInput(text)), [text]);

  const addImages = useCallback(async (files: File[]) => {
    const accepted: ComposerAttachment[] = [];
    for (const file of files) {
      if (imageCount.current >= MAX_IMAGES) break;
      const attachment = await readImage(file, imageCount.current + 1);
      if (!attachment) continue;
      imageCount.current++;
      accepted.push(attachment);
    }
    if (accepted.length > 0) setAttachments((current) => [...current, ...accepted]);
    return accepted.length;
  }, []);

  /**
   * A dropped URL the page cannot read itself. The server fetches it; the bytes
   * then go through exactly the path the attachment button uses, so the chip
   * and preview are identical. Anything that is not an image falls back to the
   * URL as text rather than vanishing.
   */
  const addDroppedUrl = useCallback(async (url: string) => {
    let added = 0;
    try {
      const response = await fetch("/api/attachments/fetch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      if (response.ok) {
        const blob = await response.blob();
        const name = decodeURIComponent(response.headers.get("x-attachment-name") ?? "dropped");
        added = await addImages([new File([blob], name, { type: blob.type })]);
      }
    } catch {
      // Offline, or the server refused it; the fallback below still applies.
    }
    if (added === 0) setText((current) => (current ? `${current} ${url}` : url));
  }, [addImages]);

  /** Large text becomes a chip so the box stays readable (§12.4). */
  const chipText = useCallback((value: string) => {
    pasteCount.current++;
    const attachment = makePaste(value, pasteCount.current);
    setAttachments((current) => [...current, attachment]);
    setText((current) => (current ? `${current} ${attachment.label}` : attachment.label));
  }, []);

  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;

    // A slash command with no attachments runs as a command.
    if (isCommandInput(trimmed) && attachments.length === 0) {
      runCommand(trimmed);
      setText("");
      setPopupOpen(false);
      return;
    }

    const { parts } = buildParts(trimmed, attachments);
    if (parts.length === 0) return;

    if (running) steer(parts);
    else send(parts);

    setText("");
    setAttachments([]);
    imageCount.current = 0;
    pasteCount.current = 0;
  }, [text, attachments, running, send, steer, runCommand]);

  // The popup stops the events it consumes before they reach here, so anything
  // that arrives is genuinely for the composer.
  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === "Escape" && running) {
      event.preventDefault();
      flashStop();
      abort();
    }
  };

  const flashStop = () => {
    setStopFlash(true);
    setTimeout(() => setStopFlash(false), 150);
  };

  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter(isSupportedImage);
    if (files.length > 0) {
      event.preventDefault();
      void addImages(files);
      return;
    }

    const pasted = event.clipboardData.getData("text");
    if (!shouldChipPaste(pasted)) return;

    event.preventDefault();
    chipText(pasted);
  };

  const removeAttachment = (id: string) => {
    setAttachments((current) => {
      const target = current.find((a) => a.id === id);
      if (target?.kind === "image") URL.revokeObjectURL(target.previewUrl);
      if (target) setText((t) => t.replace(target.label, "").replace(/\s{2,}/g, " ").trim());
      return current.filter((a) => a.id !== id);
    });
  };

  if (!sessionId) return null;

  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        setDragging(false);

        // Accept the drop before reading it. WebKitGTK reports dropEffect=none
        // and hands back empty strings for every flavour until the page has
        // claimed it — and there is no default to preserve in any case, since
        // the window-level guard in `lib/chrome.ts` cancels every drop it sees.
        event.preventDefault();
        const dt = event.dataTransfer;

        const files = [...dt.files];
        if (files.length > 0) {
          void addImages(files);
          return;
        }

        // No `File` objects — the platform handed over a URL instead (§12.4).
        const html = dt.getData("text/html");
        const url = droppedUrl({
          uriList: dt.getData("text/uri-list"),
          html,
          plain: dt.getData("text/plain"),
        });
        if (url) {
          void addDroppedUrl(url);
          return;
        }

        // Dropped text: same treatment as a paste, chipped when it is large.
        const dropped = dt.getData("text/plain");
        if (!dropped) return;
        if (shouldChipPaste(dropped)) chipText(dropped);
        else setText((current) => (current ? `${current} ${dropped}` : dropped));
        textarea.current?.focus();
      }}
      style={{
        background: dragging ? "var(--accent-soft)" : "var(--surface)",
        padding: "var(--sp-2) var(--sp-5) var(--sp-3)",
        transition: "background var(--ease)",
      }}
    >
      <div style={{ maxWidth: 760, margin: "0 auto", position: "relative" }}>
        {popupOpen && (
          <CommandPopup
            input={text}
            onAccept={(next) => {
              setText(next);
              textarea.current?.focus();
            }}
            onClose={() => setPopupOpen(false)}
          />
        )}

        {attachments.length > 0 && (
          <div
            className="row"
            style={{ flexWrap: "wrap", gap: "var(--sp-1)", marginBottom: "var(--sp-2)" }}
          >
            {attachments.map((attachment) => (
              <span key={attachment.id} className="chip" style={{ paddingRight: 2 }}>
                {attachment.kind === "image"
                  ? (
                    <img
                      src={attachment.previewUrl}
                      alt=""
                      style={{ height: 16, width: 16, objectFit: "cover", borderRadius: 2 }}
                    />
                  )
                  : null}
                {attachment.label}
                <button
                  type="button"
                  aria-label={`Remove ${attachment.label}`}
                  onClick={() =>
                    removeAttachment(attachment.id)}
                  className="dim row"
                  style={{ padding: "0 2px" }}
                >
                  <X size={11} strokeWidth={2} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}

        <div
          className="row"
          style={{
            alignItems: "flex-end",
            gap: 6,
            border: `1px solid ${focused ? "var(--accent)" : "var(--border-strong)"}`,
            borderRadius: "var(--r-4)",
            background: "var(--surface)",
            padding: "6px 6px 6px var(--sp-3)",
            boxShadow: focused
              ? `0 0 0 3px var(--accent-ring), var(--shadow-1)`
              : "var(--shadow-2)",
            transition: "border-color var(--ease), box-shadow var(--ease)",
          }}
        >
          <textarea
            ref={textarea}
            value={text}
            rows={1}
            placeholder={running ? "Steer the running turn…" : "Message Cobble"}
            aria-label={running ? "Steer the running turn" : "Message"}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={{
              flex: 1,
              resize: "none",
              border: "none",
              outline: "none",
              background: "transparent",
              fontSize: "var(--fs-2)",
              lineHeight: 1.6,
              padding: "5px 0",
              maxHeight: "40vh",
            }}
          />

          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(event) => {
              void addImages([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label="Attach image"
            title="Attach an image"
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip {...ICON} aria-hidden />
          </button>

          {running
            ? (
              <button
                type="button"
                aria-label="Stop"
                title="Stop (Esc)"
                onClick={() => {
                  flashStop();
                  abort();
                }}
                style={{ ...sendButton, background: "var(--danger)", opacity: stopFlash ? 0.5 : 1 }}
              >
                <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
              </button>
            )
            : (
              <button
                type="button"
                aria-label="Send"
                title="Send (Enter)"
                disabled={!text.trim() && attachments.length === 0}
                onClick={submit}
                style={{
                  ...sendButton,
                  background: (!text.trim() && attachments.length === 0)
                    ? "var(--surface-3)"
                    : "var(--accent)",
                  color: (!text.trim() && attachments.length === 0)
                    ? "var(--text-3)"
                    : "var(--on-accent)",
                  cursor: (!text.trim() && attachments.length === 0) ? "default" : "pointer",
                }}
              >
                <ArrowUp size={15} strokeWidth={2.5} aria-hidden />
              </button>
            )}
        </div>

        <div
          className="row dim"
          style={{
            fontSize: "var(--fs-0)",
            marginTop: 6,
            justifyContent: "center",
            gap: 5,
          }}
        >
          {running
            ? (
              <>
                <kbd className="kbd">Enter</kbd>
                <span>steers</span>
                <span>·</span>
                <kbd className="kbd">Esc</kbd>
                <span>stops</span>
              </>
            )
            : (
              <>
                <kbd className="kbd">Enter</kbd>
                <span>to send</span>
                <span>·</span>
                <kbd className="kbd">⇧↵</kbd>
                <span>newline</span>
                <span>·</span>
                <kbd className="kbd">/</kbd>
                <span>for commands</span>
              </>
            )}
        </div>
      </div>
    </div>
  );
}
