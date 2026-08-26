/**
 * Webview chrome suppression.
 *
 * The embedded webview ships browser affordances that make no sense in a
 * desktop app — a "Refresh" context menu, drag-and-drop navigation, browser
 * zoom shortcuts. None of them belong in a window that has no address bar, and
 * each one is a small reminder that this is a web page.
 *
 * Editable fields keep their menu: there the OS is offering Cut/Copy/Paste and
 * spelling, which is genuinely useful and is what a native text field does.
 */

/** True for anything a person types into. */
function isEditable(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== "function") return false;
  return Boolean(element.closest("input, textarea, [contenteditable='true']"));
}

export function installChromeSuppression(): () => void {
  const onContextMenu = (event: MouseEvent) => {
    if (isEditable(event.target)) return;
    event.preventDefault();
  };

  // Dropping a file onto the window would navigate to it, replacing the app.
  // The composer handles its own drops and stops them before they reach here.
  const onDragOver = (event: DragEvent) => event.preventDefault();
  const onDrop = (event: DragEvent) => event.preventDefault();

  // Browser zoom leaves the layout at a size the app never designed for.
  // Font size is a setting instead (Settings → Appearance).
  const onKeyDown = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey)) return;
    if (["+", "=", "-", "_", "0"].includes(event.key)) event.preventDefault();
  };
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
  };

  globalThis.addEventListener("contextmenu", onContextMenu);
  globalThis.addEventListener("dragover", onDragOver);
  globalThis.addEventListener("drop", onDrop);
  globalThis.addEventListener("keydown", onKeyDown);
  globalThis.addEventListener("wheel", onWheel, { passive: false });

  return () => {
    globalThis.removeEventListener("contextmenu", onContextMenu);
    globalThis.removeEventListener("dragover", onDragOver);
    globalThis.removeEventListener("drop", onDrop);
    globalThis.removeEventListener("keydown", onKeyDown);
    globalThis.removeEventListener("wheel", onWheel);
  };
}
