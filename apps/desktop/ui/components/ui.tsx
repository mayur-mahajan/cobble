/**
 * Shared UI primitives (PLAN.md §12.1).
 *
 * Every control the app draws itself lives here. Nothing in the product may use
 * a bare `<select>`, `<input type="checkbox">`, or an emoji glyph as an icon:
 * OS-drawn widgets are what make a desktop app read as a web page, and they
 * cannot be themed to match the token sheet.
 *
 * Icons come from lucide-react at a single stroke weight and size, so the whole
 * surface stays optically consistent.
 */

import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

/** One icon size and stroke for the whole app. */
export const ICON = { size: 15, strokeWidth: 1.75 } as const;
export const ICON_SM = { size: 13, strokeWidth: 1.75 } as const;

/* ── Select ───────────────────────────────────────────────────────────────── */

export interface SelectOption {
  value: string;
  label: string;
}

/**
 * A select the app draws itself. The native one renders an OS popup that
 * ignores the theme entirely — the single most obvious "this is a web page"
 * tell in the settings surfaces.
 */
export function Select(
  { value, options, onChange, ariaLabel, width }: {
    value: string;
    options: SelectOption[];
    onChange: (value: string) => void;
    ariaLabel?: string;
    width?: number | string;
  },
) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const current = options.find((option) => option.value === value);

  return (
    <div style={{ width: width ?? "auto" }}>
      <button
        ref={anchor}
        type="button"
        className="input row"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ justifyContent: "space-between", cursor: "pointer", textAlign: "left" }}
      >
        <span style={{ ...ellipsis, minWidth: 0 }}>{current?.label ?? value}</span>
        <ChevronDown {...ICON_SM} className="dim" style={{ flex: "none" }} aria-hidden />
      </button>

      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} role="listbox">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="option"
            aria-selected={option.value === value}
            className="menu-item"
            onClick={() => {
              onChange(option.value);
              setOpen(false);
            }}
          >
            <span style={{ flex: 1, ...ellipsis }}>{option.label}</span>
            {option.value === value && (
              <Check {...ICON_SM} style={{ color: "var(--accent)" }} aria-hidden />
            )}
          </button>
        ))}
      </Popover>
    </div>
  );
}

/* ── Popover ──────────────────────────────────────────────────────────────── */

/**
 * A menu anchored to an element but rendered at the document root.
 *
 * An absolutely-positioned menu inside a scrolling panel is clipped by that
 * panel *and* extends its scrollable area, so opening a dropdown scrolls the
 * form out from under the person. Portalling it out solves both, and lets it
 * flip above the anchor when there is no room below.
 */
export function Popover(
  { anchor, open, onClose, children, role = "menu", align = "start", minWidth }: {
    anchor: RefObject<HTMLElement | null>;
    open: boolean;
    onClose: () => void;
    children: ReactNode;
    role?: "menu" | "listbox";
    /** Which edge of the anchor the menu lines up with. */
    align?: "start" | "end";
    minWidth?: number;
  },
) {
  const surface = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Placement | undefined>();

  // Position from the anchor's live rect, and follow it while anything scrolls.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (rect) setBox(placeMenu(rect, align, minWidth));
    };
    place();
    globalThis.addEventListener("scroll", place, true);
    globalThis.addEventListener("resize", place);
    return () => {
      globalThis.removeEventListener("scroll", place, true);
      globalThis.removeEventListener("resize", place);
    };
  }, [open, anchor, align, minWidth]);

  const close = useCallback(onClose, [onClose]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      // The menu lives outside the anchor's tree, so both count as "inside".
      if (surface.current?.contains(target) || anchor.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    globalThis.addEventListener("mousedown", onPointer, true);
    globalThis.addEventListener("keydown", onKey, true);
    return () => {
      globalThis.removeEventListener("mousedown", onPointer, true);
      globalThis.removeEventListener("keydown", onKey, true);
    };
  }, [open, close, anchor]);

  if (!open || !box) return null;

  return createPortal(
    <div
      ref={surface}
      role={role}
      className="menu"
      style={{ position: "fixed", zIndex: 60, ...box }}
    >
      {children}
    </div>,
    document.body,
  );
}

interface Placement {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxHeight: number;
}

/** Below the anchor, or above it when below has less room. */
export function placeMenu(
  rect: { top: number; bottom: number; left: number; right: number; width: number },
  align: "start" | "end",
  minWidth: number | undefined,
  viewport: { width: number; height: number } = {
    width: globalThis.innerWidth,
    height: globalThis.innerHeight,
  },
): Placement {
  const GAP = 4;
  const EDGE = 8;
  const width = Math.max(minWidth ?? 0, rect.width);
  const below = viewport.height - rect.bottom - GAP - EDGE;
  const above = rect.top - GAP - EDGE;
  const flip = below < 180 && above > below;

  let left = align === "end" ? rect.right - width : rect.left;
  left = Math.min(Math.max(EDGE, left), Math.max(EDGE, viewport.width - width - EDGE));

  return flip
    ? { bottom: viewport.height - rect.top + GAP, left, minWidth: width, maxHeight: above }
    : { top: rect.bottom + GAP, left, minWidth: width, maxHeight: below };
}

/* ── Checkbox ─────────────────────────────────────────────────────────────── */

/**
 * Checkbox drawn as a button. The real input stays for assistive tech but is
 * visually hidden, so the checked state is ours to style.
 */
export function Checkbox(
  { checked, onChange, label, disabled, title }: {
    checked: boolean;
    onChange?: (checked: boolean) => void;
    label: ReactNode;
    disabled?: boolean;
    title?: string;
  },
) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      title={title}
      className="row"
      style={{
        gap: 6,
        padding: "4px var(--sp-2) 4px 6px",
        border: "1px solid var(--border)",
        borderRadius: "var(--r-full)",
        background: checked && !disabled ? "var(--accent-soft)" : "var(--surface)",
        borderColor: checked && !disabled ? "var(--accent)" : "var(--border)",
        color: disabled ? "var(--text-3)" : "var(--text)",
        fontSize: "var(--fs-1)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.7 : 1,
        transition: "background var(--ease), border-color var(--ease)",
        userSelect: "none",
      }}
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange?.(event.target.checked)}
        style={visuallyHidden}
      />
      <span
        aria-hidden
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 14,
          height: 14,
          flex: "none",
          borderRadius: 4,
          border: `1px solid ${checked ? "transparent" : "var(--border-strong)"}`,
          background: checked ? (disabled ? "var(--text-3)" : "var(--accent)") : "transparent",
          color: "var(--on-accent)",
        }}
      >
        {checked && <Check size={10} strokeWidth={3} />}
      </span>
      {label}
    </label>
  );
}

/* ── Toggle ───────────────────────────────────────────────────────────────── */

export function Toggle(
  { checked, onChange, ariaLabel }: {
    checked: boolean;
    onChange: (checked: boolean) => void;
    ariaLabel: string;
  },
) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      style={{
        width: 34,
        height: 20,
        flex: "none",
        borderRadius: "var(--r-full)",
        background: checked ? "var(--accent)" : "var(--surface-3)",
        padding: 2,
        transition: "background var(--ease)",
      }}
    >
      <span
        aria-hidden
        style={{
          display: "block",
          width: 16,
          height: 16,
          borderRadius: "50%",
          background: "#fff",
          boxShadow: "var(--shadow-1)",
          transform: `translateX(${checked ? 14 : 0}px)`,
          transition: "transform var(--ease)",
        }}
      />
    </button>
  );
}

/* ── Colour swatch ────────────────────────────────────────────────────────── */

/** A palette, not the OS colour picker — six choices beat sixteen million. */
export const PROFILE_COLORS = [
  "#5B62E0",
  "#2F9E62",
  "#D5484C",
  "#BD8018",
  "#8B5CF6",
  "#0EA5E9",
] as const;

export function ColorPicker(
  { value, onChange }: { value: string; onChange: (value: string) => void },
) {
  return (
    <div className="row" style={{ gap: 6 }}>
      {PROFILE_COLORS.map((color) => {
        const active = color.toLowerCase() === value.toLowerCase();
        return (
          <button
            key={color}
            type="button"
            aria-label={`Colour ${color}`}
            aria-pressed={active}
            onClick={() => onChange(color)}
            style={{
              width: 18,
              height: 18,
              borderRadius: "50%",
              background: color,
              boxShadow: active
                ? `0 0 0 2px var(--surface), 0 0 0 4px ${color}`
                : "var(--shadow-1)",
              transition: "box-shadow var(--ease)",
            }}
          />
        );
      })}
    </div>
  );
}

/* ── Icon picker ──────────────────────────────────────────────────────────── */

/**
 * Pick one of a fixed set. Rendered in the profile's own colour, because the
 * two together are what identifies an agent at a glance in the sidebar.
 */
export function IconPicker(
  { value, color, onChange, options }: {
    value: string;
    color: string;
    onChange: (name: string) => void;
    options: Array<{ name: string; icon: (props: Record<string, unknown>) => ReactNode }>;
  },
) {
  return (
    <div
      role="radiogroup"
      aria-label="Icon"
      style={{ display: "flex", flexWrap: "wrap", gap: 4, maxWidth: 300 }}
    >
      {options.map((option) => {
        const active = option.name === value;
        const Icon = option.icon;
        return (
          <button
            key={option.name}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={option.name}
            title={option.name}
            onClick={() => onChange(option.name)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 26,
              height: 26,
              borderRadius: "var(--r-2)",
              border: `1px solid ${active ? color : "var(--border)"}`,
              background: active ? "var(--surface-2)" : "var(--surface)",
              color: active ? color : "var(--text-3)",
              transition: "border-color var(--ease), color var(--ease)",
            }}
          >
            <Icon size={14} strokeWidth={1.75} aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

/* ── Field ────────────────────────────────────────────────────────────────── */

export function Field(
  { label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode },
) {
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <div className="row" style={{ gap: "var(--sp-2)" }}>
        <span style={{ fontSize: "var(--fs-1)", fontWeight: 500 }}>{label}</span>
        {hint && <span className="dim" style={{ fontSize: "var(--fs-0)" }}>{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/** A titled group with a hairline above it — the spine of every settings page. */
export function Section(
  { title, hint, children, actions }: {
    title: string;
    hint?: ReactNode;
    children: ReactNode;
    actions?: ReactNode;
  },
) {
  return (
    <section style={{ display: "grid", gap: "var(--sp-3)" }}>
      <div className="row" style={{ gap: "var(--sp-2)" }}>
        <span className="label">{title}</span>
        {hint && <span className="dim" style={{ fontSize: "var(--fs-0)" }}>{hint}</span>}
        <span style={{ flex: 1 }} />
        {actions}
      </div>
      {children}
    </section>
  );
}

/* ── helpers ──────────────────────────────────────────────────────────────── */

export const ellipsis = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
} as const;

const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

/** Close a popover when the pointer goes elsewhere or Escape is pressed. */
export function useCloseOnOutside(
  ref: { current: HTMLElement | null },
  open: boolean,
  close: () => void,
): void {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    globalThis.addEventListener("mousedown", onPointer);
    globalThis.addEventListener("keydown", onKey);
    return () => {
      globalThis.removeEventListener("mousedown", onPointer);
      globalThis.removeEventListener("keydown", onKey);
    };
  }, [open, close, ref]);
}
