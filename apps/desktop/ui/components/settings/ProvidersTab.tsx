/**
 * Providers settings (PLAN.md §13.1).
 *
 * The three built-in providers need only a key. A custom endpoint — Ollama, LM
 * Studio, vLLM, OpenRouter, anything speaking the OpenAI Chat Completions shape
 * — needs a name, a base URL, an optional key, and the models it serves, since
 * such an endpoint has no catalogue Cobble could ship.
 */

import { useEffect, useState } from "react";
import { KeyRound, Pencil, Plus, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useStore } from "../../lib/store.ts";
import type { Settings, SpendResponse } from "../../lib/types.ts";
import { ellipsis, Field, ICON, ICON_SM } from "../ui.tsx";

const BUILT_IN = [
  { id: "anthropic", label: "Anthropic", hint: "console.anthropic.com" },
  { id: "openai", label: "OpenAI", hint: "platform.openai.com" },
  { id: "google", label: "Google Gemini", hint: "aistudio.google.com" },
] as const;

export function ProvidersTab(
  { credentials, settings, onSave }: {
    credentials: string[];
    settings: Settings;
    onSave: (patch: Partial<Settings>) => void;
  },
) {
  const backend = useStore((s) => s.secretBackend);
  const backendReason = useStore((s) => s.secretBackendReason);
  const [spend, setSpend] = useState<SpendResponse["providers"]>([]);

  useEffect(() => {
    void api.spend().then((response) => setSpend(response.providers)).catch(() => {});
  }, []);

  const spentOn = (id: string) => spend.find((entry) => entry.provider === id);

  return (
    <>
      <SecretStoreNote backend={backend} reason={backendReason} />

      {BUILT_IN.map((provider) => (
        <KeyField
          key={provider.id}
          id={provider.id}
          label={provider.label}
          hint={provider.hint}
          isSet={credentials.includes(provider.id)}
          spend={spentOn(provider.id)}
        />
      ))}

      <CustomProviders
        settings={settings}
        onSave={onSave}
        credentials={credentials}
        spend={spend}
      />
    </>
  );
}

/**
 * What a provider has cost since Cobble first ran.
 *
 * Rolled up as records are appended, so it is the sum of every assistant
 * message attributed to that provider — not an estimate.
 */
export function SpendBadge({ spend }: { spend?: SpendResponse["providers"][number] }) {
  if (!spend || spend.messages === 0) return null;
  const unknown = spend.cost.total === 0 && spend.usage.outputTokens > 0;

  return (
    <span
      className="chip"
      title={`${formatUsd(spend.cost.total)} across ${spend.messages} messages · ` +
        `${spend.usage.inputTokens.toLocaleString()} input, ` +
        `${spend.usage.cachedInputTokens.toLocaleString()} cached, ` +
        `${spend.usage.outputTokens.toLocaleString()} output tokens · ` +
        `since ${new Date(spend.firstAt).toLocaleDateString()}`}
      style={{ fontVariantNumeric: "tabular-nums" }}
    >
      {unknown ? "cost unknown" : formatUsd(spend.cost.total)}
    </span>
  );
}

/** Small spends still need to read as money, not as scientific notation. */
export function formatUsd(total: number): string {
  if (total === 0) return "$0.00";
  if (total < 0.01) return `$${total.toFixed(4)}`;
  return `$${total.toFixed(2)}`;
}

/** Where keys actually go. People deserve to know, and it is one line. */
function SecretStoreNote({ backend, reason }: { backend: string; reason?: string }) {
  const label: Record<string, string> = {
    "macos-keychain": "the macOS Keychain",
    "secret-service": "the system keyring",
    dpapi: "Windows DPAPI",
    file: "a file in your Cobble folder",
  };
  const secure = backend !== "file";

  return (
    <div
      className="row"
      style={{
        gap: 6,
        fontSize: "var(--fs-1)",
        color: secure ? "var(--text-2)" : "var(--warn)",
        padding: "var(--sp-2) var(--sp-3)",
        borderRadius: "var(--r-2)",
        background: "var(--surface-2)",
      }}
    >
      {secure
        ? <ShieldCheck {...ICON_SM} style={{ color: "var(--ok)" }} aria-hidden />
        : <TriangleAlert {...ICON_SM} aria-hidden />}
      <span>
        Keys are stored in {label[backend] ?? backend}
        {reason ? ` · ${reason}` : ""}
      </span>
    </div>
  );
}

function KeyField(
  { id, label, hint, isSet, spend }: {
    id: string;
    label: string;
    hint?: string;
    isSet: boolean;
    spend?: SpendResponse["providers"][number];
  },
) {
  const refresh = useStore((s) => s.refresh);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const save = () => {
    setBusy(true);
    void api.setCredential(id, draft)
      .then(() => {
        setDraft("");
        return refresh("settings");
      })
      .finally(() => setBusy(false));
  };

  return (
    <Field
      label={label}
      hint={
        <span className="row" style={{ gap: 6 }}>
          <span>{isSet ? "Key set" : hint}</span>
          <SpendBadge spend={spend} />
        </span>
      }
    >
      <div className="row" style={{ gap: 6 }}>
        <div style={{ position: "relative", flex: 1 }}>
          <KeyRound
            {...ICON_SM}
            className="dim"
            aria-hidden
            style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)" }}
          />
          <input
            type="password"
            className="input"
            aria-label={`${label} API key`}
            placeholder={isSet ? "••••••••••••••••" : "Paste an API key"}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && draft) save();
            }}
            style={{ paddingLeft: 26 }}
          />
        </div>
        <button type="button" className="btn" disabled={!draft || busy} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </button>
        {isSet && (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove the ${label} key`}
            title="Remove this key"
            onClick={() => {
              void api.setCredential(id, "").then(() => refresh("settings"));
            }}
          >
            <Trash2 {...ICON} aria-hidden />
          </button>
        )}
      </div>
    </Field>
  );
}

/* ── Custom OpenAI-compatible endpoints ───────────────────────────────────── */

/** One model row in the editor. Pricing is optional and blank means unknown. */
export interface ModelDraft {
  model: string;
  contextWindow: string;
  maxOutputTokens: string;
  inputPerMTok: string;
  cacheReadPerMTok: string;
  outputPerMTok: string;
}

export interface Draft {
  /** The id being edited, or undefined when adding. */
  original?: string;
  id: string;
  baseUrl: string;
  apiKey: string;
  models: ModelDraft[];
}

const EMPTY_MODEL: ModelDraft = {
  model: "",
  contextWindow: "128000",
  maxOutputTokens: "8192",
  inputPerMTok: "",
  cacheReadPerMTok: "",
  outputPerMTok: "",
};

const EMPTY_DRAFT: Draft = { id: "", baseUrl: "", apiKey: "", models: [{ ...EMPTY_MODEL }] };

function CustomProviders(
  { settings, onSave, credentials, spend }: {
    settings: Settings;
    onSave: (patch: Partial<Settings>) => void;
    credentials: string[];
    spend: SpendResponse["providers"];
  },
) {
  const refresh = useStore((s) => s.refresh);
  const compat = settings.providers.compat ?? [];
  const [draft, setDraft] = useState<Draft | undefined>();
  const [error, setError] = useState<string | undefined>();

  const commit = async () => {
    if (!draft) return;
    const problem = validateDraft(draft, compat.map((c) => c.id));
    if (problem) {
      setError(problem);
      return;
    }
    setError(undefined);

    const entry = {
      id: draft.id.trim(),
      baseUrl: draft.baseUrl.trim(),
      models: draft.models.filter((m) => m.model.trim()).map((m) =>
        toModelInfo(draft.id.trim(), m)
      ),
    };

    const next = draft.original
      ? compat.map((c) => (c.id === draft.original ? entry : c))
      : [...compat, entry];
    onSave({ providers: { ...settings.providers, compat: next } });

    // A rename leaves the old key stranded under a name nothing reads, so it
    // moves with the provider.
    if (draft.original && draft.original !== entry.id && credentials.includes(draft.original)) {
      await api.setCredential(draft.original, "");
    }
    if (draft.apiKey) await api.setCredential(entry.id, draft.apiKey);

    setDraft(undefined);
    await refresh("settings");
  };

  const remove = (id: string) => {
    onSave({
      providers: { ...settings.providers, compat: compat.filter((c) => c.id !== id) },
    });
    void api.setCredential(id, "").then(() => refresh("settings"));
  };

  return (
    <Field
      label="Custom providers"
      hint="Any endpoint speaking the OpenAI Chat Completions API"
    >
      <div style={{ display: "grid", gap: 6 }}>
        {compat.map((endpoint) => (
          <div
            key={endpoint.id}
            className="row hover-parent"
            style={{
              gap: "var(--sp-2)",
              padding: "var(--sp-2) var(--sp-3)",
              border: "1px solid var(--border)",
              borderRadius: "var(--r-2)",
              fontSize: "var(--fs-1)",
            }}
          >
            <span style={{ fontWeight: 500 }}>{endpoint.id}</span>
            <code className="dim" style={{ flex: 1, minWidth: 0, ...ellipsis }}>
              {endpoint.baseUrl}
            </code>
            <span className="chip">
              {endpoint.models.length} model{endpoint.models.length === 1 ? "" : "s"}
            </span>
            <span className="chip">
              {credentials.includes(endpoint.id) ? "Key set" : "No key"}
            </span>
            <SpendBadge spend={spend.find((entry) => entry.provider === endpoint.id)} />
            <button
              type="button"
              className="icon-btn hover-reveal"
              aria-label={`Edit ${endpoint.id}`}
              title="Edit"
              onClick={() => {
                setError(undefined);
                setDraft(fromEndpoint(endpoint));
              }}
            >
              <Pencil {...ICON_SM} aria-hidden />
            </button>
            <button
              type="button"
              className="icon-btn hover-reveal"
              aria-label={`Remove ${endpoint.id}`}
              title="Remove"
              onClick={() => remove(endpoint.id)}
            >
              <Trash2 {...ICON_SM} aria-hidden />
            </button>
          </div>
        ))}

        {compat.length === 0 && !draft && (
          <span className="dim" style={{ fontSize: "var(--fs-1)" }}>
            None yet · add a local or self-hosted endpoint
          </span>
        )}

        {draft
          ? (
            <ProviderForm
              draft={draft}
              error={error}
              onChange={setDraft}
              onCommit={() => void commit()}
              onCancel={() => {
                setDraft(undefined);
                setError(undefined);
              }}
            />
          )
          : (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setError(undefined);
                setDraft({ ...EMPTY_DRAFT, models: [{ ...EMPTY_MODEL }] });
              }}
              style={{ justifySelf: "start" }}
            >
              <Plus {...ICON} aria-hidden />
              Add a provider
            </button>
          )}
      </div>
    </Field>
  );
}

function ProviderForm(
  { draft, error, onChange, onCommit, onCancel }: {
    draft: Draft;
    error?: string;
    onChange: (draft: Draft) => void;
    onCommit: () => void;
    onCancel: () => void;
  },
) {
  const editing = Boolean(draft.original);
  const setModel = (index: number, patch: Partial<ModelDraft>) =>
    onChange({
      ...draft,
      models: draft.models.map((m, i) => (i === index ? { ...m, ...patch } : m)),
    });

  return (
    <div
      style={{
        display: "grid",
        gap: "var(--sp-3)",
        padding: "var(--sp-3)",
        border: "1px solid var(--border-strong)",
        borderRadius: "var(--r-2)",
        background: "var(--surface-2)",
      }}
    >
      <div className="row" style={{ gap: 6 }}>
        <input
          className="input"
          aria-label="Provider name"
          placeholder="Name, e.g. ollama"
          value={draft.id}
          onChange={(event) => onChange({ ...draft, id: event.target.value })}
          style={{ flex: 1 }}
        />
        <input
          className="input"
          aria-label="Base URL"
          placeholder="http://localhost:11434/v1"
          value={draft.baseUrl}
          onChange={(event) => onChange({ ...draft, baseUrl: event.target.value })}
          style={{ flex: 2 }}
        />
      </div>

      <input
        type="password"
        className="input"
        aria-label="API key"
        placeholder={editing
          ? "API key — leave blank to keep the current one"
          : "API key (leave blank if the endpoint needs none)"}
        value={draft.apiKey}
        onChange={(event) => onChange({ ...draft, apiKey: event.target.value })}
      />

      <div style={{ display: "grid", gap: 4 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="label" style={{ flex: 1 }}>Models</span>
          <span className="dim" style={{ fontSize: "var(--fs-0)" }}>
            Pricing is USD per million tokens · leave blank if it is free
          </span>
        </div>

        <div
          className="row dim"
          style={{ gap: 6, fontSize: "var(--fs-0)", padding: "0 2px" }}
        >
          <span style={{ flex: 2 }}>Model id</span>
          <span style={{ flex: 1 }}>Context</span>
          <span style={{ flex: 1 }}>Max out</span>
          <span style={{ flex: 1 }}>Input $/M</span>
          <span style={{ flex: 1 }}>Cached $/M</span>
          <span style={{ flex: 1 }}>Output $/M</span>
          <span style={{ width: 24 }} />
        </div>

        {draft.models.map((model, index) => (
          <div key={index} className="row" style={{ gap: 6 }}>
            <input
              className="input"
              aria-label={`Model ${index + 1} id`}
              placeholder="llama3.1"
              value={model.model}
              onChange={(event) => setModel(index, { model: event.target.value })}
              style={{ flex: 2 }}
            />
            <input
              className="input"
              aria-label={`Model ${index + 1} context window`}
              inputMode="numeric"
              placeholder="128000"
              value={model.contextWindow}
              onChange={(event) => setModel(index, { contextWindow: event.target.value })}
              style={{ flex: 1 }}
            />
            <input
              className="input"
              aria-label={`Model ${index + 1} max output tokens`}
              inputMode="numeric"
              placeholder="8192"
              value={model.maxOutputTokens}
              onChange={(event) => setModel(index, { maxOutputTokens: event.target.value })}
              style={{ flex: 1 }}
            />
            <input
              className="input"
              aria-label={`Model ${index + 1} input price`}
              inputMode="decimal"
              placeholder="0"
              value={model.inputPerMTok}
              onChange={(event) => setModel(index, { inputPerMTok: event.target.value })}
              style={{ flex: 1 }}
            />
            <input
              className="input"
              aria-label={`Model ${index + 1} cached input price`}
              inputMode="decimal"
              placeholder="same as input"
              value={model.cacheReadPerMTok}
              onChange={(event) => setModel(index, { cacheReadPerMTok: event.target.value })}
              style={{ flex: 1 }}
            />
            <input
              className="input"
              aria-label={`Model ${index + 1} output price`}
              inputMode="decimal"
              placeholder="0"
              value={model.outputPerMTok}
              onChange={(event) => setModel(index, { outputPerMTok: event.target.value })}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={`Remove model ${index + 1}`}
              disabled={draft.models.length === 1}
              onClick={() =>
                onChange({ ...draft, models: draft.models.filter((_, i) => i !== index) })}
              style={{ width: 24, height: 24 }}
            >
              <Trash2 size={12} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        ))}

        <button
          type="button"
          className="btn"
          data-variant="ghost"
          onClick={() => onChange({ ...draft, models: [...draft.models, { ...EMPTY_MODEL }] })}
          style={{ justifySelf: "start" }}
        >
          <Plus {...ICON_SM} aria-hidden />
          Add a model
        </button>
      </div>

      {error && <span style={{ color: "var(--danger)", fontSize: "var(--fs-0)" }}>{error}</span>}

      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn" data-variant="primary" onClick={onCommit}>
          {editing ? "Save changes" : "Add provider"}
        </button>
        <button type="button" className="btn" data-variant="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/* ── Conversion ───────────────────────────────────────────────────────────── */

/** Reject what the settings schema would reject anyway, but say why here. */
export function validateDraft(draft: Draft, existing: string[]): string | undefined {
  const id = draft.id.trim();
  if (!id) return "The provider needs a name";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    return "The name may use lowercase letters, digits, and dashes";
  }
  if (["anthropic", "openai", "google"].includes(id)) return `"${id}" is a built-in provider`;
  // A rename may take a free name; keeping its own is not a collision.
  if (id !== draft.original && existing.includes(id)) return `"${id}" is already configured`;

  const url = draft.baseUrl.trim();
  if (!url) return "The base URL is required";
  try {
    const parsed = new URL(url);
    if (!parsed.protocol.startsWith("http")) return "The base URL must be http or https";
  } catch {
    return "That is not a valid URL";
  }

  const named = draft.models.filter((model) => model.model.trim());
  if (named.length === 0) return "List at least one model this endpoint serves";

  for (const model of named) {
    if (!Number.isFinite(Number(model.contextWindow)) || Number(model.contextWindow) <= 0) {
      return `"${model.model}" needs a context window in tokens`;
    }
    if (!Number.isFinite(Number(model.maxOutputTokens)) || Number(model.maxOutputTokens) <= 0) {
      return `"${model.model}" needs a maximum output size in tokens`;
    }
    if (Number(model.maxOutputTokens) > Number(model.contextWindow)) {
      return `"${model.model}" cannot output more tokens than its context holds`;
    }
    for (const price of [model.inputPerMTok, model.cacheReadPerMTok, model.outputPerMTok]) {
      if (price.trim() && (!Number.isFinite(Number(price)) || Number(price) < 0)) {
        return `"${model.model}" has a price that is not a number`;
      }
    }
  }
  return undefined;
}

/**
 * A row becomes a catalogue entry.
 *
 * Pricing left blank stays `undefined` rather than becoming zero: the cost line
 * then reports "unknown" instead of confidently saying a paid endpoint is free.
 */
export function toModelInfo(providerId: string, draft: ModelDraft) {
  const num = (value: string) => {
    const parsed = Number(value);
    return value.trim() === "" || !Number.isFinite(parsed) ? undefined : parsed;
  };

  const input = num(draft.inputPerMTok);
  const output = num(draft.outputPerMTok);
  const cacheRead = num(draft.cacheReadPerMTok);
  const priced = input !== undefined || output !== undefined || cacheRead !== undefined;

  return {
    ref: { provider: providerId, model: draft.model.trim() },
    displayName: draft.model.trim(),
    contextWindow: Number(draft.contextWindow) || 128_000,
    maxOutputTokens: Number(draft.maxOutputTokens) || 8_192,
    supports: {
      tools: true,
      images: false,
      reasoning: false,
      // A stated cache-read rate is the only signal a compat endpoint gives
      // that it caches at all.
      promptCaching: cacheRead !== undefined,
    },
    ...(priced
      ? {
        pricing: {
          inputPerMTok: input ?? 0,
          outputPerMTok: output ?? 0,
          // Left blank, cached tokens bill at the full input rate — see
          // `computeCost`. Better to overstate than to quietly under-report.
          ...(cacheRead === undefined ? {} : { cacheReadPerMTok: cacheRead }),
        },
      }
      : {}),
  };
}

/** The stored endpoint becomes an editable draft. */
export function fromEndpoint(
  endpoint: { id: string; baseUrl: string; models: Array<Record<string, unknown>> },
): Draft {
  return {
    original: endpoint.id,
    id: endpoint.id,
    baseUrl: endpoint.baseUrl,
    // Never round-tripped through the UI: the stored secret stays where it is
    // unless the person types a new one.
    apiKey: "",
    models: endpoint.models.length === 0 ? [{ ...EMPTY_MODEL }] : endpoint.models.map((model) => {
      const ref = model.ref as { model: string };
      const pricing = model.pricing as
        | { inputPerMTok?: number; outputPerMTok?: number; cacheReadPerMTok?: number }
        | undefined;
      const show = (value: number | undefined) => (value === undefined ? "" : String(value));
      return {
        model: ref.model,
        contextWindow: String(model.contextWindow ?? 128_000),
        maxOutputTokens: String(model.maxOutputTokens ?? 8_192),
        inputPerMTok: show(pricing?.inputPerMTok),
        cacheReadPerMTok: show(pricing?.cacheReadPerMTok),
        outputPerMTok: show(pricing?.outputPerMTok),
      };
    }),
  };
}
