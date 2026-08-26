/**
 * Right rail panels (PLAN.md §13.3): skills, MCP, extensions, tasks, and the
 * plugin inspector.
 */

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useStore } from "../../lib/store.ts";
import { ICON } from "../ui.tsx";

export function Rail() {
  const rail = useStore((s) => s.rail);
  const setRail = useStore((s) => s.setRail);

  return (
    <aside className="rail">
      <div
        className="row"
        style={{
          padding: "var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-3)",
          borderBottom: "1px solid var(--border)",
          position: "sticky",
          top: 0,
          zIndex: 1,
          minHeight: 44,
          background: "var(--bg)",
        }}
      >
        <span
          style={{
            fontWeight: 600,
            fontSize: "var(--fs-2)",
            textTransform: "capitalize",
            flex: 1,
          }}
        >
          {rail}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label="Close panel"
          onClick={() => setRail(null)}
        >
          <X {...ICON} aria-hidden />
        </button>
      </div>

      <div style={{ padding: "var(--sp-3)" }}>
        {rail === "skills" && <SkillsPanel />}
        {rail === "mcp" && <McpPanel />}
        {rail === "extensions" && <ExtensionsPanel />}
        {rail === "tasks" && <TasksPanel />}
        {rail === "plugins" && <PluginsPanel />}
      </div>
    </aside>
  );
}

function Section({ children }: { children: React.ReactNode }) {
  return <div style={{ display: "grid", gap: "var(--sp-2)" }}>{children}</div>;
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="card"
      style={{
        padding: "var(--sp-3)",
        display: "grid",
        gap: 5,
        fontSize: "var(--fs-1)",
      }}
    >
      {children}
    </div>
  );
}

// ── Skills ────────────────────────────────────────────────────────────────────

function SkillsPanel() {
  const skills = useStore((s) => s.skills);
  const runCommand = useStore((s) => s.runCommand);
  const [viewing, setViewing] = useState<string | undefined>();
  const [body, setBody] = useState("");

  useEffect(() => {
    if (!viewing) return;
    void api.skill(viewing).then((response) => setBody(response.body)).catch(() => setBody(""));
  }, [viewing]);

  if (viewing) {
    return (
      <Section>
        <button type="button" className="dim" onClick={() => setViewing(undefined)}>
          ‹ Back
        </button>
        <pre
          style={{
            whiteSpace: "pre-wrap",
            fontSize: "var(--fs-1)",
            background: "var(--surface-2)",
            padding: "var(--sp-2)",
            borderRadius: "var(--r-1)",
          }}
        >
          {body}
        </pre>
      </Section>
    );
  }

  return (
    <Section>
      {skills.length === 0 && <div className="empty">No skills</div>}
      {skills.map((skill) => (
        <Card key={skill.name}>
          <div className="row">
            <span style={{ fontWeight: 500, flex: 1 }}>{skill.name}</span>
            <span className="chip">{skill.source}</span>
          </div>
          <div className="dim">{skill.description}</div>
          <div className="row" style={{ gap: "var(--sp-1)" }}>
            <button type="button" className="btn" onClick={() => setViewing(skill.name)}>
              View
            </button>
            <button type="button" className="btn" onClick={() => runCommand(`/${skill.name}`)}>
              Run
            </button>
            {skill.source !== "builtin" && (
              <button
                type="button"
                className="btn"
                data-variant="danger"
                onClick={() =>
                  void api.deleteSkill(skill.name)
                    .then(() => useStore.getState().refresh("skills"))}
              >
                Delete
              </button>
            )}
          </div>
        </Card>
      ))}
      <button type="button" className="btn" onClick={() => runCommand("/skill new my-skill")}>
        New skill
      </button>
    </Section>
  );
}

// ── MCP ───────────────────────────────────────────────────────────────────────

function McpPanel() {
  const servers = useStore((s) => s.mcp);
  const runCommand = useStore((s) => s.runCommand);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");

  const dot = (state: string) =>
    state === "connected"
      ? "var(--ok)"
      : state === "connecting"
      ? "var(--warn)"
      : state === "disabled"
      ? "var(--text-3)"
      : "var(--danger)";

  return (
    <Section>
      {servers.length === 0 && <div className="empty">No servers</div>}
      {servers.map((server) => (
        <Card key={server.name}>
          <div className="row">
            <span
              aria-hidden
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: dot(server.status.state),
              }}
            />
            <span style={{ fontWeight: 500, flex: 1 }}>{server.name}</span>
            <span className="dim">{server.tools.length} tools</span>
          </div>
          {server.status.reason && (
            <div style={{ color: "var(--danger)" }}>{server.status.reason}</div>
          )}
          <div className="row" style={{ gap: "var(--sp-1)" }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                runCommand(
                  `/mcp ${
                    server.status.state === "disabled" ? "enable" : "disable"
                  } ${server.name}`,
                )}
            >
              {server.status.state === "disabled" ? "Enable" : "Disable"}
            </button>
            <button
              type="button"
              className="btn"
              data-variant="danger"
              onClick={() => runCommand(`/mcp remove ${server.name}`)}
            >
              Remove
            </button>
          </div>
        </Card>
      ))}

      <Card>
        <div style={{ fontWeight: 500 }}>Add server</div>
        <input
          placeholder="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          style={fieldStyle}
        />
        <input
          placeholder="https://… or a command"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          style={fieldStyle}
        />
        <button
          type="button"
          className="btn"
          disabled={!name || !target}
          onClick={() => {
            runCommand(`/mcp add ${name} ${target}`);
            setName("");
            setTarget("");
          }}
        >
          Add
        </button>
      </Card>
    </Section>
  );
}

// ── Extensions ────────────────────────────────────────────────────────────────

function ExtensionsPanel() {
  const extensions = useStore((s) => s.extensions);
  const refresh = useStore((s) => s.refresh);
  const [viewing, setViewing] = useState<string | undefined>();
  const [source, setSource] = useState("");

  useEffect(() => {
    if (!viewing) return;
    void api.extensionSource(viewing)
      .then((response) => setSource(response.source))
      .catch(() => setSource(""));
  }, [viewing]);

  if (viewing) {
    return (
      <Section>
        <button type="button" className="dim" onClick={() => setViewing(undefined)}>‹ Back</button>
        <pre
          style={{
            whiteSpace: "pre-wrap",
            fontSize: "var(--fs-1)",
            background: "var(--surface-2)",
            padding: "var(--sp-2)",
            borderRadius: "var(--r-1)",
            overflowX: "auto",
          }}
        >
          {source}
        </pre>
      </Section>
    );
  }

  return (
    <Section>
      {extensions.length === 0 && <div className="empty">No extensions</div>}
      {extensions.map((extension) => (
        <Card key={extension.name}>
          <div className="row">
            <span style={{ fontWeight: 500, flex: 1 }}>{extension.name}</span>
            <span
              className="chip"
              style={{ color: extension.status === "failed" ? "var(--danger)" : undefined }}
            >
              {extension.status}
            </span>
          </div>
          <div className="dim">{extension.error ?? extension.description}</div>
          {extension.registered?.tools.length
            ? (
              <div className="dim" style={{ fontSize: "var(--fs-0)" }}>
                tools: {extension.registered.tools.join(", ")}
              </div>
            )
            : null}
          <div className="row" style={{ gap: "var(--sp-1)" }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void api.patchExtension(extension.name, {
                  enabled: extension.status === "disabled",
                })
                  .then(() => refresh("extensions"))}
            >
              {extension.status === "disabled" ? "Enable" : "Disable"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void api.patchExtension(extension.name, { reload: true })
                  .then(() => refresh("extensions"))}
            >
              Reload
            </button>
            <button type="button" className="btn" onClick={() => setViewing(extension.name)}>
              Code
            </button>
            <button
              type="button"
              className="btn"
              data-variant="danger"
              onClick={() =>
                void api.deleteExtension(extension.name).then(() => refresh("extensions"))}
            >
              Remove
            </button>
          </div>
        </Card>
      ))}
    </Section>
  );
}

// ── Tasks (cron) ──────────────────────────────────────────────────────────────

function TasksPanel() {
  const cron = useStore((s) => s.cron);
  const refresh = useStore((s) => s.refresh);
  const openSession = useStore((s) => s.openSession);

  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [prompt, setPrompt] = useState("");

  const presets: Array<[string, string]> = [
    ["Daily 09:00", "0 9 * * *"],
    ["Weekdays 09:00", "0 9 * * 1-5"],
    ["Weekly Monday", "0 9 * * 1"],
    ["Every 15 min", "*/15 * * * *"],
  ];

  return (
    <Section>
      {cron.jobs.length === 0 && <div className="empty">No scheduled tasks</div>}
      {cron.jobs.map((job) => (
        <Card key={job.id}>
          <div className="row">
            <span style={{ fontWeight: 500, flex: 1 }}>{job.name}</span>
            <span className="chip">{job.enabled ? "on" : "off"}</span>
          </div>
          <div className="dim">{job.scheduleText}</div>
          {job.nextRun && (
            <div className="dim" style={{ fontSize: "var(--fs-0)" }}>
              next {new Date(job.nextRun).toLocaleString()}
            </div>
          )}
          {job.lastRun && (
            <button
              type="button"
              className="dim"
              style={{ fontSize: "var(--fs-0)", textAlign: "left" }}
              onClick={() => void openSession(job.lastRun!.sessionId)}
            >
              last run {job.lastRun.status} ›
            </button>
          )}
          <div className="row" style={{ gap: "var(--sp-1)" }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void api.updateCron(job.id, { enabled: !job.enabled }).then(() => refresh("cron"))}
            >
              {job.enabled ? "Disable" : "Enable"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void api.runCron(job.id).then(() => refresh("cron"))}
            >
              Run now
            </button>
            <button
              type="button"
              className="btn"
              data-variant="danger"
              onClick={() => void api.deleteCron(job.id).then(() => refresh("cron"))}
            >
              Delete
            </button>
          </div>
        </Card>
      ))}

      <Card>
        <div style={{ fontWeight: 500 }}>New task</div>
        <input
          placeholder="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          style={fieldStyle}
        />
        <div className="row" style={{ flexWrap: "wrap", gap: "var(--sp-1)" }}>
          {presets.map(([label, expression]) => (
            <button
              key={expression}
              type="button"
              className="chip"
              onClick={() => setSchedule(expression)}
              style={{
                cursor: "pointer",
                borderColor: schedule === expression ? "var(--accent)" : undefined,
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          placeholder="Cron expression"
          value={schedule}
          onChange={(e) => setSchedule(e.target.value)}
          style={{ ...fieldStyle, fontFamily: "var(--mono)" }}
        />
        <textarea
          placeholder="What should the agent do?"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          style={fieldStyle}
        />
        <button
          type="button"
          className="btn"
          data-variant="primary"
          disabled={!name || !prompt}
          onClick={() => {
            const profile = useStore.getState().defaultProfile;
            const cwd = useStore.getState().meta?.workspace ?? "";
            void api.addCron({ name, schedule, prompt, profile, cwd, enabled: true })
              .then(() => {
                setName("");
                setPrompt("");
                return refresh("cron");
              })
              .catch(() => {});
          }}
        >
          Schedule
        </button>
      </Card>
    </Section>
  );
}

// ── Plugin inspector (dev mode, §13.3) ────────────────────────────────────────

interface FiberNode {
  uid: number;
  name: string;
  state: string;
  inject: string[];
  provide: string[];
  error?: string;
  effects: Array<{ label: string; children: unknown[] }>;
  children: FiberNode[];
}

function PluginsPanel() {
  const [tree, setTree] = useState<FiberNode | undefined>();

  useEffect(() => {
    void api.plugins().then((response) => setTree(response.tree as FiberNode)).catch(() => {});
  }, []);

  if (!tree) return <div className="empty">Loading</div>;
  return <FiberView node={tree} depth={0} />;
}

function FiberView({ node, depth }: { node: FiberNode; depth: number }) {
  const [open, setOpen] = useState(depth < 1);
  const color = node.state === "active"
    ? "var(--ok)"
    : node.state === "failed"
    ? "var(--danger)"
    : "var(--text-3)";

  return (
    <div style={{ paddingLeft: depth === 0 ? 0 : "var(--sp-3)" }}>
      <button
        type="button"
        className="row"
        onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", textAlign: "left", fontSize: "var(--fs-1)" }}
      >
        <span aria-hidden style={{ width: 6, height: 6, borderRadius: "50%", background: color }} />
        <span style={{ fontWeight: 500 }}>{node.name}</span>
        <span className="dim">#{node.uid}</span>
        <span className="dim" style={{ flex: 1, textAlign: "right" }}>{node.state}</span>
      </button>

      {open && (
        <div style={{ paddingLeft: "var(--sp-3)" }}>
          {node.error && (
            <div style={{ color: "var(--danger)", fontSize: "var(--fs-0)" }}>{node.error}</div>
          )}
          {node.provide.length > 0 && (
            <div className="dim" style={{ fontSize: "var(--fs-0)" }}>
              provides {node.provide.join(", ")}
            </div>
          )}
          {node.effects.length > 0 && (
            <div className="dim" style={{ fontSize: "var(--fs-0)" }}>
              {node.effects.map((effect) => effect.label).join(" · ")}
            </div>
          )}
          {node.children.map((child) => (
            <FiberView key={child.uid} node={child} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

const fieldStyle: React.CSSProperties = {
  padding: "var(--sp-1) var(--sp-2)",
  border: "1px solid var(--border)",
  borderRadius: "var(--r-1)",
  background: "var(--bg)",
  fontSize: "var(--fs-1)",
  width: "100%",
};
