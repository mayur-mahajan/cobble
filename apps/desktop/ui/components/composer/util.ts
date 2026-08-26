/** Composer helpers (PLAN.md §12.3). */

/**
 * A leading `/` opens the command popup. `//` escapes it, and a path-looking
 * string is prose — non-matching `/` text sends as a plain message anyway.
 */
export function isCommandInput(text: string): boolean {
  return text.startsWith("/") && !text.startsWith("//") && text.length > 1 &&
    !text.startsWith("/ ");
}
