/**
 * Agents manager (PLAN.md §13.2).
 *
 * A profile has five unrelated concerns — identity, capability, knowledge,
 * restriction, and instruction — and stacking all of them in one scroll made
 * the panel a wall. They are tabs now, so each screen answers one question.
 *
 * This is also where the locked base capability set is made visible (§10.2):
 * those tools render checked and disabled with a caption saying why.
 */

import { useEffect, useMemo, useState } from "react";
import {
  FileText,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
  User,
  Wrench,
  X,
} from "lucide-react";
import { api } from "../../lib/api.ts";
import { useStore } from "../../lib/store.ts";
import type { ModelInfo, PermissionRule, ProfileInfo } from "../../lib/types.ts";
import {
  Checkbox,
  ColorPicker,
  ellipsis,
  Field,
  ICON,
  ICON_SM,
  IconPicker,
  Select,
  Toggle,
} from "../ui.tsx";
import { PROFILE_ICONS, profileIcon } from "../icons.ts";

type Tab = "general" | "tools" | "skills" | "rules" | "prompt";

const TABS: Array<{ name: Tab; label: string; icon: typeof User }> = [
  { name: "general", label: "General", icon: User },
  { name: "tools", label: "Tools", icon: Wrench },
  { name: "skills", label: "Skills", icon: Sparkles },
  { name: "rules", label: "Rules", icon: ShieldCheck },
  { name: "prompt", label: "Prompt", icon: FileText },
];

export function AgentsManager({ initial }: { initial?: string }) {
  const profiles = useStore((s) => s.profiles);
  const baseTools = useStore((s) => s.baseTools);
  const refresh = useStore((s) => s.refresh);

  const [selected, setSelected] = useState<string | undefined>(initial ?? profiles[0]?.name);
  const [draft, setDraft] = useState<ProfileInfo | undefined>();
  const [optionalTools, setOptionalTools] = useState<string[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [tab, setTab] = useState<Tab>("general");
  const [saving, setSaving] = useState(false);

  const saved = profiles.find((p) => p.name === selected);

  useEffect(() => {
    void api.models().then((response) => setModels(response.models)).catch(() => {});
  }, []);

  useEffect(() => {
    setDraft(saved ? { ...saved } : undefined);
    if (!saved) return;
    void api.resolvedAgent(saved.name)
      .then((response) =>
        setOptionalTools(response.resolved.toolNames.filter((t) => !baseTools.includes(t)))
      )
      .catch(() => setOptionalTools([]));
  }, [selected, profiles, baseTools, saved]);

  // Save is only offered when there is something to save; a button that always
  // looks live tells you nothing about whether your edit landed.
  const dirty = useMemo(
    () => Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved)),
    [draft, saved],
  );

  const save = () => {
    if (!draft) return;
    setSaving(true);
    void api.saveAgent(draft.name, {
      name: draft.name,
      description: draft.description,
      icon: draft.icon,
      color: draft.color,
      model: draft.model,
      reasoning: draft.reasoning,
      prompt: draft.prompt,
      tools: draft.tools,
      skills: draft.skills,
      mcp: draft.mcp,
      agentsMd: draft.agentsMd,
      permissionMode: draft.permissionMode,
      extraRules: draft.extraRules,
      promptBody: draft.promptBody,
    })
      .then(() => refresh("agents"))
      .finally(() => setSaving(false));
  };

  const patch = (next: Partial<ProfileInfo>) => draft && setDraft({ ...draft, ...next });

  return (
    <>
      <Header dirty={dirty} saving={saving} onSave={save} />

      <div style={{ display: "grid", gridTemplateColumns: "196px 1fr", minHeight: 460 }}>
        <ProfileList selected={selected} onSelect={setSelected} />

        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          {!draft && <div className="empty">Select an agent</div>}

          {draft && (
            <>
              <div
                className="row"
                style={{
                  gap: 2,
                  padding: "var(--sp-3) var(--sp-4) 0",
                  borderBottom: "1px solid var(--border)",
                }}
              >
                {TABS.map(({ name, label, icon: Icon }) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setTab(name)}
                    aria-pressed={tab === name}
                    className="row"
                    style={{
                      gap: 6,
                      padding: "5px var(--sp-2) 9px",
                      marginBottom: -1,
                      fontSize: "var(--fs-1)",
                      fontWeight: 500,
                      color: tab === name ? "var(--text)" : "var(--text-2)",
                      borderBottom: `2px solid ${tab === name ? "var(--accent)" : "transparent"}`,
                      transition: "color var(--ease)",
                    }}
                  >
                    <Icon {...ICON_SM} aria-hidden />
                    {label}
                  </button>
                ))}
              </div>

              <div
                style={{
                  padding: "var(--sp-4)",
                  display: "grid",
                  gap: "var(--sp-4)",
                  alignContent: "start",
                  maxHeight: "62vh",
                  overflowY: "auto",
                }}
              >
                {draft.warnings.map((warning, index) => <Warning key={index}>{warning}</Warning>)}

                {tab === "general" && <GeneralTab draft={draft} models={models} onChange={patch} />}
                {tab === "tools" && (
                  <ToolsTab draft={draft} optionalTools={optionalTools} onChange={patch} />
                )}
                {tab === "skills" && <SkillsTab draft={draft} onChange={patch} />}
                {tab === "rules" && <RulesTab draft={draft} onChange={patch} />}
                {tab === "prompt" && <PromptTab draft={draft} onChange={patch} />}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

// ── Chrome ────────────────────────────────────────────────────────────────────

function Header({ dirty, saving, onSave }: {
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
}) {
  const setOverlay = useStore((s) => s.setOverlay);
  return (
    <div
      className="row"
      style={{
        padding: "var(--sp-3) var(--sp-3) var(--sp-3) var(--sp-4)",
        borderBottom: "1px solid var(--border)",
        background: "var(--surface)",
      }}
    >
      <span style={{ fontWeight: 600, fontSize: "var(--fs-3)", letterSpacing: -0.2 }}>Agents</span>
      <span style={{ flex: 1 }} />
      {dirty && <span className="dim" style={{ fontSize: "var(--fs-0)" }}>Unsaved changes</span>}
      <button
        type="button"
        className="btn"
        data-variant="primary"
        onClick={onSave}
        disabled={!dirty || saving}
      >
        {saving ? "Saving…" : "Save"}
      </button>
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

function ProfileList(
  { selected, onSelect }: { selected?: string; onSelect: (name: string) => void },
) {
  const profiles = useStore((s) => s.profiles);
  return (
    <div
      style={{
        borderRight: "1px solid var(--border)",
        padding: "var(--sp-2)",
        background: "var(--bg)",
        display: "grid",
        alignContent: "start",
        gap: 1,
      }}
    >
      {profiles.map((profile) => (
        <button
          key={profile.name}
          type="button"
          onClick={() => onSelect(profile.name)}
          className="menu-item"
          data-active={selected === profile.name}
          style={{ padding: "6px var(--sp-2)" }}
        >
          <ProfileGlyph profile={profile} />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              fontWeight: selected === profile.name ? 500 : 400,
              ...ellipsis,
            }}
          >
            {profile.name}
          </span>
          {profile.warnings.length > 0 && (
            <TriangleAlert size={12} strokeWidth={1.75} style={{ color: "var(--warn)" }} />
          )}
        </button>
      ))}
    </div>
  );
}

/** The profile's icon in its colour — the pair that identifies it everywhere. */
function ProfileGlyph({ profile }: { profile: ProfileInfo }) {
  const Icon = profileIcon(profile.icon);
  return (
    <Icon
      size={14}
      strokeWidth={1.75}
      aria-hidden
      style={{ color: profile.color, flex: "none" }}
    />
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="row"
      style={{
        gap: 6,
        fontSize: "var(--fs-1)",
        color: "var(--warn)",
        padding: "var(--sp-2)",
        borderRadius: "var(--r-2)",
        background: "var(--surface-2)",
      }}
    >
      <TriangleAlert {...ICON_SM} aria-hidden />
      {children}
    </div>
  );
}

interface TabProps {
  draft: ProfileInfo;
  onChange: (patch: Partial<ProfileInfo>) => void;
}

// ── General ───────────────────────────────────────────────────────────────────

function GeneralTab(
  { draft, models, onChange }: TabProps & { models: ModelInfo[] },
) {
  const current = `${draft.model.provider}/${draft.model.model}`;
  const modelOptions = models.map((model) => ({
    value: `${model.ref.provider}/${model.ref.model}`,
    label: `${model.displayName} · ${model.ref.provider}`,
  }));

  // The profile may point at a provider that is not configured. Dropping it from
  // the list would show an empty select and silently lose the setting on save,
  // so it stays, labelled for what it is.
  if (!modelOptions.some((option) => option.value === current)) {
    modelOptions.unshift({ value: current, label: `${draft.model.model} · not configured` });
  }

  return (
    <>
      <Field label="Description" hint="Shown in the agent switcher">
        <input
          className="input"
          value={draft.description}
          onChange={(event) => onChange({ description: event.target.value })}
        />
      </Field>

      <Field label="Model" hint="What new sessions on this agent start with">
        <Select
          ariaLabel="Model"
          width={360}
          value={current}
          options={modelOptions}
          onChange={(value) => {
            const [provider, ...rest] = value.split("/");
            if (provider && rest.length > 0) {
              onChange({ model: { provider, model: rest.join("/") } });
            }
          }}
        />
      </Field>

      <div className="row" style={{ gap: "var(--sp-4)", alignItems: "flex-start" }}>
        <Field label="Reasoning" hint="Per-provider thinking effort">
          <Select
            ariaLabel="Reasoning"
            width={140}
            value={draft.reasoning}
            options={["off", "low", "medium", "high"].map((value) => ({ value, label: value }))}
            onChange={(value) => onChange({ reasoning: value as ProfileInfo["reasoning"] })}
          />
        </Field>

        <Field label="Permission mode" hint="When no rule matches">
          <Select
            ariaLabel="Permission mode"
            width={200}
            value={draft.permissionMode ?? ""}
            options={[
              { value: "", label: "Use the global setting" },
              { value: "ask", label: "Ask" },
              { value: "acceptEdits", label: "Accept edits" },
              { value: "readOnly", label: "Read only" },
            ]}
            onChange={(value) =>
              onChange({
                permissionMode: (value || undefined) as ProfileInfo["permissionMode"] | undefined,
              })}
          />
        </Field>

        <Field label="Colour" hint="Marks its sessions">
          <div style={{ paddingTop: 6 }}>
            <ColorPicker value={draft.color} onChange={(color) => onChange({ color })} />
          </div>
        </Field>
      </div>

      <Field label="Icon" hint="Shown beside the agent's name and its sessions">
        <IconPicker
          value={draft.icon}
          color={draft.color}
          options={PROFILE_ICONS}
          onChange={(icon: string) => onChange({ icon })}
        />
      </Field>
    </>
  );
}

// ── Tools ─────────────────────────────────────────────────────────────────────

function ToolsTab(
  { draft, optionalTools, onChange }: TabProps & { optionalTools: string[] },
) {
  const baseTools = useStore((s) => s.baseTools);
  const servers = useStore((s) => s.mcp);

  return (
    <>
      <Field
        label="Always available"
        hint="Built-in · every agent has these, and none can remove them"
      >
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          {baseTools.map((tool) => (
            <Checkbox
              key={tool}
              checked
              disabled
              label={<code style={{ fontSize: "var(--fs-1)" }}>{tool}</code>}
              title="Every agent has this tool"
            />
          ))}
        </div>
      </Field>

      <Field label="Optional tools" hint={optionalTools.join(", ") || "none resolved"}>
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          {["shell", "fetch", "mcp__*"].map((pattern) => (
            <Checkbox
              key={pattern}
              checked={draft.tools.includes(pattern)}
              label={<code style={{ fontSize: "var(--fs-1)" }}>{pattern}</code>}
              onChange={() =>
                onChange({
                  tools: draft.tools.includes(pattern)
                    ? draft.tools.filter((t) => t !== pattern)
                    : [...draft.tools, pattern],
                })}
            />
          ))}
        </div>
      </Field>

      <Field label="MCP servers" hint="Which of mcp.json this agent connects">
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          <Checkbox
            checked={draft.mcp.includes("*")}
            label="All servers"
            onChange={() => onChange({ mcp: draft.mcp.includes("*") ? [] : ["*"] })}
          />
          {servers.map((server) => (
            <Checkbox
              key={server.name}
              disabled={draft.mcp.includes("*")}
              checked={draft.mcp.includes("*") || draft.mcp.includes(server.name)}
              label={server.name}
              onChange={() =>
                onChange({
                  mcp: draft.mcp.includes(server.name)
                    ? draft.mcp.filter((m) => m !== server.name)
                    : [...draft.mcp, server.name],
                })}
            />
          ))}
          {servers.length === 0 && (
            <span className="dim" style={{ fontSize: "var(--fs-1)" }}>None configured</span>
          )}
        </div>
      </Field>
    </>
  );
}

// ── Skills ────────────────────────────────────────────────────────────────────

function SkillsTab({ draft, onChange }: TabProps) {
  const skills = useStore((s) => s.skills);
  const own = skills.filter((s) => s.source !== "builtin");
  const builtin = skills.filter((s) => s.source === "builtin");

  return (
    <>
      <Field label="Skills" hint="Procedures this agent can reach">
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          <Checkbox
            checked={draft.skills.includes("*")}
            label="All skills"
            onChange={() => onChange({ skills: draft.skills.includes("*") ? [] : ["*"] })}
          />
          {own.map((skill) => (
            <Checkbox
              key={skill.name}
              disabled={draft.skills.includes("*")}
              checked={draft.skills.includes("*") || draft.skills.includes(skill.name)}
              label={skill.name}
              onChange={() =>
                onChange({
                  skills: draft.skills.includes(skill.name)
                    ? draft.skills.filter((s) => s !== skill.name)
                    : [...draft.skills, skill.name],
                })}
            />
          ))}
          {own.length === 0 && (
            <span className="dim" style={{ fontSize: "var(--fs-1)" }}>
              No skills of your own yet
            </span>
          )}
        </div>
      </Field>

      <Field label="Built-in" hint="Always included, whatever the list above says">
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          {builtin.map((skill) => (
            <Checkbox
              key={skill.name}
              checked
              disabled
              label={skill.name}
            />
          ))}
        </div>
      </Field>
    </>
  );
}

// ── Rules ─────────────────────────────────────────────────────────────────────

const PRESETS: Array<{ label: string; rules: PermissionRule[] }> = [
  { label: "No shell", rules: [{ tool: "shell", action: "deny" }] },
  {
    label: "Ask before writing",
    rules: [{ tool: "write", action: "ask" }, { tool: "edit", action: "ask" }],
  },
  { label: "No network", rules: [{ tool: "fetch", action: "deny" }] },
];

function RulesTab({ draft, onChange }: TabProps) {
  const [rule, setRule] = useState<PermissionRule>({ tool: "", action: "ask" });

  const add = (rules: PermissionRule[]) => {
    const merged = [...draft.extraRules];
    for (const candidate of rules) {
      const exists = merged.some((r) =>
        r.tool === candidate.tool && r.specifier === candidate.specifier &&
        r.action === candidate.action
      );
      if (!exists) merged.push(candidate);
    }
    onChange({ extraRules: merged });
  };

  return (
    <>
      <Field
        label="Restrictions"
        hint="This, not tool removal, is how an agent is restricted"
      >
        <div style={{ display: "grid", gap: 3 }}>
          {draft.extraRules.map((existing, index) => (
            <div
              key={index}
              className="row hover-parent"
              style={{
                fontSize: "var(--fs-1)",
                padding: "4px var(--sp-2)",
                borderRadius: "var(--r-2)",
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
                  onChange({ extraRules: draft.extraRules.filter((_, i) => i !== index) })}
              >
                <Trash2 size={12} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          ))}
          {draft.extraRules.length === 0 && (
            <span className="dim" style={{ fontSize: "var(--fs-1)" }}>
              No restrictions · the global permission mode decides
            </span>
          )}
        </div>
      </Field>

      <Field label="Add a rule">
        <div className="row" style={{ gap: 6 }}>
          <Select
            ariaLabel="Rule action"
            width={104}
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
              add([rule]);
              setRule({ tool: "", action: "ask" });
            }}
          >
            <Plus {...ICON_SM} aria-hidden />
            Add
          </button>
        </div>
      </Field>

      <Field label="Presets" hint="Deny wins, then allow, then ask">
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          {PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="btn"
              onClick={() => add(preset.rules)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </Field>
    </>
  );
}

/** Rule actions read at a glance: deny is red, allow green, ask neutral. */
export function RuleBadge({ action }: { action: PermissionRule["action"] }) {
  const color = action === "deny"
    ? "var(--danger)"
    : action === "allow"
    ? "var(--ok)"
    : "var(--text-2)";
  return (
    <span
      className="row"
      style={{ gap: 4, flex: "none", width: 56, fontSize: "var(--fs-0)", fontWeight: 500, color }}
    >
      <span
        aria-hidden
        style={{ width: 5, height: 5, borderRadius: "50%", background: color, flex: "none" }}
      />
      {action}
    </span>
  );
}

// ── Prompt ────────────────────────────────────────────────────────────────────

function PromptTab({ draft, onChange }: TabProps) {
  return (
    <>
      <Field label="System prompt" hint={draft.prompt}>
        <textarea
          className="input"
          value={draft.promptBody}
          onChange={(event) => onChange({ promptBody: event.target.value })}
          rows={18}
          style={{
            fontFamily: "var(--mono)",
            fontSize: "var(--fs-1)",
            lineHeight: 1.6,
            background: "var(--surface-2)",
            padding: "var(--sp-3)",
          }}
        />
      </Field>

      <div className="row" style={{ gap: "var(--sp-3)" }}>
        <div style={{ flex: 1 }}>
          <span style={{ fontSize: "var(--fs-1)", fontWeight: 500 }}>Project instructions</span>
          <div className="dim" style={{ fontSize: "var(--fs-0)" }}>
            Read AGENTS.md from the working folder and everything above it
          </div>
        </div>
        <Toggle
          ariaLabel="Project instructions"
          checked={draft.agentsMd}
          onChange={(agentsMd) => onChange({ agentsMd })}
        />
      </div>
    </>
  );
}
