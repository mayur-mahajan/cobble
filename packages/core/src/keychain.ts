/**
 * OS keychain backend for `ctx.credentials` (PLAN.md §1.3, §17).
 *
 * API keys are the only genuinely dangerous thing Cobble stores, and a JSON
 * file — even at 0600 — is readable by anything running as the user, and lands
 * in backups. Each platform already has a vetted place for this:
 *
 * - macOS   `security` → the login keychain
 * - Linux   `secret-tool` → the Secret Service (GNOME Keyring, KWallet)
 * - Windows PowerShell DPAPI → ciphertext only the current user can decrypt
 *
 * Every backend is probed once at startup by round-tripping a canary value. If
 * the platform tool is missing or refuses (a headless Linux box with no keyring,
 * a locked keychain), the file backend takes over — a working app with a warning
 * beats a broken one with a principle.
 *
 * The three platform vaults live in `platform/keychain/` behind `SecretBackend`.
 * What is here is what none of them own: the file fallback, the id index, and
 * the probe that decides between them.
 */

import { type Exec, spawn } from "./platform/exec.ts";
import { keychainFor } from "./platform/keychain/mod.ts";
import type { FileStore, Index, SecretBackend } from "./platform/keychain/backend.ts";

export {
  type FileStore,
  type Index,
  type KeychainDeps,
  type SecretBackend,
  SERVICE,
} from "./platform/keychain/mod.ts";

/* ── File fallback ────────────────────────────────────────────────────────── */

export function fileBackend(store: FileStore): SecretBackend {
  return {
    name: "file",
    async get(id) {
      return (await store.read())[id];
    },
    async set(id, secret) {
      const map = await store.read();
      map[id] = secret;
      await store.write(map);
    },
    async delete(id) {
      const map = await store.read();
      delete map[id];
      await store.write(map);
    },
    async list() {
      return Object.keys(await store.read()).sort();
    },
  };
}

/* ── Index ────────────────────────────────────────────────────────────────── */

/**
 * Which ids the keychain holds. `security` and `secret-tool` cannot list items
 * by service portably, and the UI needs to say "key set" without reading the
 * secret — so the *names* live in a plain file and the values never do.
 */
export function jsonIndex(store: FileStore): Index {
  return {
    async read() {
      return Object.keys(await store.read()).sort();
    },
    async add(id) {
      const map = await store.read();
      map[id] = "keychain";
      await store.write(map);
    },
    async remove(id) {
      const map = await store.read();
      delete map[id];
      await store.write(map);
    },
  };
}

/* ── Selection ────────────────────────────────────────────────────────────── */

export interface BackendChoice {
  backend: SecretBackend;
  /** Why the platform backend was not used, when it was not. */
  reason?: string;
}

/**
 * Pick a backend by round-tripping a canary. A tool that exists but cannot
 * actually store anything — a locked keychain, a Linux box with no keyring
 * daemon — must fail here, not on the person's first API key.
 */
export async function chooseBackend(
  options: { index: Index; store: FileStore; os?: typeof Deno.build.os; exec?: Exec },
): Promise<BackendChoice> {
  const os = options.os ?? Deno.build.os;
  const candidate = keychainFor(os, {
    index: options.index,
    store: options.store,
    exec: options.exec ?? spawn,
  });

  if (!candidate) {
    return { backend: fileBackend(options.store), reason: `no keychain backend for ${os}` };
  }

  const canary = "cobble-probe";
  try {
    await candidate.set(canary, "ok");
    const read = await candidate.get(canary);
    await candidate.delete(canary);
    if (read !== "ok") {
      return { backend: fileBackend(options.store), reason: "the keychain did not read back" };
    }
    return { backend: candidate };
  } catch (error) {
    await candidate.delete(canary).catch(() => {});
    return {
      backend: fileBackend(options.store),
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
