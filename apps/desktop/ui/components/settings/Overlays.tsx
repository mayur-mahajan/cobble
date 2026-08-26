/**
 * Overlay surfaces (PLAN.md §13.1, §13.2): settings and the agents manager.
 *
 * The agents manager is the primary way to create and edit agent roles, and it
 * is where the locked base capability set is made visible (§10.2): those tools
 * render checked and disabled, with a "Built-in · always on" caption.
 */

import { useState } from "react";
import { Blocks, Palette, Plus, Settings2, ShieldCheck, Trash2, X } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useStore } from "../../lib/store.ts";
import type { PermissionRule, Settings } from "../../lib/types.ts";
import { AgentsManager, RuleBadge } from "./AgentsManager.tsx";
import { ProvidersTab } from "./ProvidersTab.tsx";
import { ellipsis, Field, ICON, ICON_SM, Select, Toggle } from "../ui.tsx";

export function Overlays() {
  const overlay = useStore((s) => s.overlay);
  const setOverlay = useStore((s) => s.setOverlay);

  if (!overlay) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOverlay(null);
      }}
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--overlay-scrim)",
        backdropFilter: "blur(2px)",
        display: "grid",
        placeItems: "center",
        zIndex: 50,
        padding: "var(--sp-5)",
      }}
    >
      <div
        style={{
          width: "min(920px, 100%)",
          maxHeight: "88vh",
          overflow: "auto",
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: "var(--r-4)",
          boxShadow: "var(--shadow-3)",
        }}
      >
        {overlay.kind === "settings" ? <SettingsPanel /> : <AgentsManager initial={overlay.name} />}
      </div>
    </div>
  );
}

function Header({ title, children }: { title: string; children?: React.ReactNode }) {
  const setOverlay = useStore((s) => s.setOverlay);
  return (
    <div
      className="row"
      style={{
        padding: "var(--sp-3) var(--sp-3) var(--sp-3) var(--sp-4)",
        borderBottom: "1px solid var(--border)",
        position: "sticky",
        top: 0,
        background: "var(--surface)",
        zIndex: 2,
      }}
    >
      <span style={{ fontWeight: 600, fontSize: "var(--fs-3)", letterSpacing: -0.2 }}>{title}</span>
      <span style={{ flex: 1 }} />
      {children}
      <button
        type="button"
        className="icon-btn"
        aria-label="Close"
        onClick={() => setOverlay(null)}
      >
        <X {...ICON} aria-hidden />
      </button>
    </div>
  );
}

// ── Settings (§13.1) ──────────────────────────────────────────────────────────

type Tab = "providers" | "permissions" | "appearance" | "advanced";

const TABS: Array<{ name: Tab; icon: typeof Blocks }> = [
  { name: "providers", icon: Blocks },
  { name: "permissions", icon: ShieldCheck },
  { name: "appearance", icon: Palette },
  { name: "advanced", icon: Settings2 },
];

function SettingsPanel() {
  const settings = useStore((s) => s.settings);
  const credentials = useStore((s) => s.credentials);
  const meta = useStore((s) => s.meta);
  const refresh = useStore((s) => s.refresh);
  const [tab, setTab] = useState<Tab>("providers");

  if (!settings) return <div className="empty">Loading</div>;

  const save = (patch: Partial<Settings>) =>
    void api.saveSettings(patch).then(() => refresh("settings"));

  return (
    <>
      <Header title="Settings" />
      <div
        className="row"
        style={{
          padding: "var(--sp-3) var(--sp-4) 0",
          gap: 2,
        }}
      >
        {TABS.map(({ name, icon: Icon }) => (
          <button
            key={name}
            type="button"
            onClick={() => setTab(name)}
            aria-pressed={tab === name}
            className="row"
            style={{
              gap: 6,
              padding: "5px var(--sp-2)",
              fontSize: "var(--fs-1)",
              fontWeight: 500,
              borderRadius: "var(--r-2)",
              textTransform: "capitalize",
              background: tab === name ? "var(--surface-2)" : "transparent",
              color: tab === name ? "var(--text)" : "var(--text-2)",
              transition: "background var(--ease), color var(--ease)",
            }}
          >
            <Icon {...ICON_SM} aria-hidden />
            {name}
          </button>
        ))}
      </div>

      <div style={{ padding: "var(--sp-4)", display: "grid", gap: "var(--sp-4)" }}>
        {tab === "providers" && (
          <ProvidersTab credentials={credentials} settings={settings} onSave={save} />
        )}

        {tab === "permissions" && <PermissionsTab settings={settings} onSave={save} />}

        {tab === "appearance" && (
          <>
            <Field label="Theme">
              <div className="row" style={{ gap: "var(--sp-1)" }}>
                {(["system", "light", "dark"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className="btn"
                    data-variant={settings.theme === value ? "primary" : undefined}
                    onClick={() => save({ theme: value })}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </Field>
            <Field label="Font size" hint={`${settings.ui.fontSize}px`}>
              <input
                type="range"
                className="range"
                min={11}
                max={17}
                value={settings.ui.fontSize}
                onChange={(event) =>
                  save({ ui: { ...settings.ui, fontSize: Number(event.target.value) } })}
              />
            </Field>
          </>
        )}

        {tab === "advanced" && (
          <>
            <Field label="Home" hint="COBBLE_HOME">
              <code>{meta?.home}</code>
            </Field>
            <Field label="Workspace" hint="Default folder for new sessions">
              <code>{meta?.workspace}</code>
            </Field>
            <Field label="Telemetry" hint="Nothing leaves this machine unless OTEL_DENO is set">
              <Toggle
                ariaLabel="Telemetry"
                checked={settings.telemetry.enabled}
                onChange={(enabled) => save({ telemetry: { enabled } })}
              />
            </Field>
            <Field label="Auto-compaction">
              <Toggle
                ariaLabel="Auto-compaction"
                checked={settings.compaction.auto}
                onChange={(auto) => save({ compaction: { ...settings.compaction, auto } })}
              />
            </Field>
            <Field
              label="Compaction threshold"
              hint={`${
                Math.round(settings.compaction.thresholdRatio * 100)
              }% of the context window`}
            >
              <input
                type="range"
                className="range"
                min={30}
                max={95}
                value={Math.round(settings.compaction.thresholdRatio * 100)}
                onChange={(event) =>
                  save({
                    compaction: {
                      ...settings.compaction,
                      thresholdRatio: Number(event.target.value) / 100,
                    },
                  })}
              />
            </Field>
            <Field label="Developer mode" hint="Shows the plugin inspector">
              <Toggle
                ariaLabel="Developer mode"
                checked={settings.ui.devMode}
                onChange={(devMode) => save({ ui: { ...settings.ui, devMode } })}
              />
            </Field>
          </>
        )}
      </div>
    </>
  );
}

function PermissionsTab(
  { settings, onSave }: { settings: Settings; onSave: (patch: Partial<Settings>) => void },
) {
  const [rule, setRule] = useState<PermissionRule>({ tool: "", action: "ask" });

  return (
    <>
      <Field label="Mode" hint="What happens when no rule matches">
        <div className="row" style={{ gap: "var(--sp-1)" }}>
          {(["ask", "acceptEdits", "readOnly"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className="btn"
              data-variant={settings.permissions.mode === mode ? "primary" : undefined}
              onClick={() => onSave({ permissions: { ...settings.permissions, mode } })}
            >
              {mode}
            </button>
          ))}
        </div>
      </Field>

      <Field label="Rules" hint="Deny wins, then allow, then ask">
        <div style={{ display: "grid", gap: 2 }}>
          {settings.permissions.rules.map((existing, index) => (
            <div
              key={index}
              className="row hover-parent"
              style={{
                fontSize: "var(--fs-1)",
                padding: "3px var(--sp-2)",
                borderRadius: "var(--r-1)",
                background: "var(--surface-2)",
              }}
            >
              <RuleBadge action={existing.action} />
              <code style={{ flex: 1, minWidth: 0, ...ellipsis }}>
                {existing.tool}
                {existing.specifier ? ` ${existing.specifier}` : ""}
              </code>
              <button
                type="button"
                className="icon-btn hover-reveal"
                aria-label="Remove rule"
                style={{ width: 20, height: 20 }}
                onClick={() =>
                  onSave({
                    permissions: {
                      ...settings.permissions,
                      rules: settings.permissions.rules.filter((_, i) => i !== index),
                    },
                  })}
              >
                <Trash2 size={12} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          ))}
          {settings.permissions.rules.length === 0 && <span className="dim">No rules</span>}
        </div>

        <div className="row" style={{ gap: "var(--sp-1)", marginTop: "var(--sp-2)" }}>
          <Select
            ariaLabel="Rule action"
            width={110}
            value={rule.action}
            options={[
              { value: "allow", label: "allow" },
              { value: "ask", label: "ask" },
              { value: "deny", label: "deny" },
            ]}
            onChange={(value) =>
              setRule((r) => ({ ...r, action: value as PermissionRule["action"] }))}
          />
          <input
            className="input"
            placeholder="tool"
            value={rule.tool}
            onChange={(event) => setRule((r) => ({ ...r, tool: event.target.value }))}
            style={{ flex: 1 }}
          />
          <input
            className="input"
            placeholder="specifier (optional)"
            value={rule.specifier ?? ""}
            onChange={(event) =>
              setRule((r) => ({ ...r, specifier: event.target.value || undefined }))}
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="btn"
            disabled={!rule.tool}
            onClick={() => {
              onSave({
                permissions: {
                  ...settings.permissions,
                  rules: [...settings.permissions.rules, rule],
                },
              });
              setRule({ tool: "", action: "ask" });
            }}
          >
            <Plus {...ICON_SM} aria-hidden />
            Add
          </button>
        </div>
      </Field>
    </>
  );
}

// ── Agents manager (§13.2) ────────────────────────────────────────────────────

/* Field, Toggle, Select, and Checkbox all come from `../ui.tsx` — one look for
 * every control in the app, and no OS-drawn widgets. */
