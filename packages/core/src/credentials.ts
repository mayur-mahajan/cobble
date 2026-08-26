/**
 * `ctx.credentials` (PLAN.md §7.1, §1.3 "Secrets").
 *
 * Secrets go to the OS keychain — macOS Keychain, the Linux Secret Service, or
 * Windows DPAPI — and fall back to `credentials.json` at 0o600 only where no
 * platform backend works. `backend` names which one is live so the settings UI
 * can say so; values are never returned to the UI, which only learns whether a
 * key is set (§13.1).
 */

import { definePlugin } from "@cobble/kernel";
import { writeJsonAtomic } from "./settings.ts";
import {
  chooseBackend,
  fileBackend,
  type FileStore,
  jsonIndex,
  type SecretBackend,
} from "./keychain.ts";

export interface CredentialsService {
  get(id: string): Promise<string | undefined>;
  set(id: string, secret: string): Promise<void>;
  delete(id: string): Promise<void>;
  /** Ids that have a secret stored. Never the secrets themselves. */
  list(): Promise<string[]>;
  readonly path: string;
  /** Which store is live: `macos-keychain`, `secret-service`, `dpapi`, `file`. */
  readonly backend: SecretBackend["name"];
  /** Why the platform keychain was not used, when it was not. */
  readonly backendReason?: string;
}

declare module "@cobble/kernel" {
  interface Context {
    credentials: CredentialsService;
  }
  interface Events {
    "credentials/changed"(id: string, present: boolean): void;
  }
}

type Store = Record<string, string>;

async function readStore(path: string): Promise<Store> {
  try {
    const parsed = JSON.parse(await Deno.readTextFile(path)) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: Store = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw error;
  }
}

async function writeStore(path: string, store: Store): Promise<void> {
  await writeJsonAtomic(path, store);
  // Windows has no POSIX modes; the file lives under the user profile, whose
  // ACLs already restrict it to the owner.
  if (Deno.build.os !== "windows") {
    await Deno.chmod(path, 0o600);
  }
}

/**
 * Environment fallbacks, so a user with `ANTHROPIC_API_KEY` already exported can
 * run Cobble without storing anything on disk.
 */
const ENV_FALLBACK: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
};

function envFallback(id: string): string | undefined {
  const envVar = ENV_FALLBACK[id];
  if (!envVar) return undefined;
  try {
    return Deno.env.get(envVar) || undefined;
  } catch {
    return undefined; // --allow-env not granted
  }
}

/** The JSON file, used as the fallback store and as the keychain's id index. */
function fileStore(path: string): FileStore {
  return {
    read: () => readStore(path),
    write: (map) => writeStore(path, map),
  };
}

/**
 * Build the service over a chosen backend.
 *
 * Exported separately from `openCredentials` so tests can drive a backend
 * directly without probing the machine's real keychain.
 */
export function createCredentials(
  path: string,
  emit: (id: string, present: boolean) => void,
  backend: SecretBackend = fileBackend(fileStore(path)),
  backendReason?: string,
): CredentialsService {
  return {
    path,
    backend: backend.name,
    backendReason,
    async get(id) {
      return (await backend.get(id)) ?? envFallback(id);
    },
    async set(id, secret) {
      await backend.set(id, secret);
      emit(id, true);
    },
    async delete(id) {
      await backend.delete(id);
      emit(id, false);
    },
    async list() {
      const ids = new Set(await backend.list());
      for (const id of Object.keys(ENV_FALLBACK)) {
        if (envFallback(id)) ids.add(id);
      }
      return [...ids].sort();
    },
  };
}

/**
 * Open the credentials service, probing for a platform keychain first.
 *
 * A secret already in `credentials.json` from an earlier version is migrated
 * into the keychain and removed from the file, so upgrading actually improves
 * where the key lives rather than leaving a copy behind.
 */
export async function openCredentials(
  path: string,
  emit: (id: string, present: boolean) => void,
): Promise<CredentialsService> {
  const store = fileStore(path);
  const { backend, reason } = await chooseBackend({ index: jsonIndex(store), store });

  if (backend.name !== "file") {
    await migrateFromFile(store, backend);
  }
  return createCredentials(path, emit, backend, reason);
}

/** Move plaintext secrets out of the file and into the keychain, once. */
async function migrateFromFile(store: FileStore, backend: SecretBackend): Promise<void> {
  const map = await store.read();
  const plaintext = Object.entries(map).filter(([, value]) => value !== "keychain");
  if (plaintext.length === 0) return;

  for (const [id, secret] of plaintext) {
    try {
      await backend.set(id, secret);
    } catch {
      return; // Leave the file as it is rather than losing a key.
    }
  }
  // Every secret is in the keychain now; the file keeps only the id index.
  await store.write(Object.fromEntries(Object.keys(map).map((id) => [id, "keychain"])));
}

export interface CredentialsConfig {
  /**
   * `keychain` probes the platform store; `file` skips it.
   *
   * The default is `file` because probing spawns a subprocess and writes a
   * canary to the *real* login keychain — fine for the app, wrong for a test
   * suite. The desktop bundle opts in explicitly.
   */
  backend?: "keychain" | "file";
}

export const credentialsPlugin = definePlugin<CredentialsConfig | undefined>({
  name: "credentials",
  inject: ["paths"],
  provide: ["credentials"],
  apply: async (ctx, config) => {
    const emit = (id: string, present: boolean) => ctx.emit("credentials/changed", id, present);

    if (config?.backend !== "keychain") {
      ctx.provide("credentials", createCredentials(ctx.paths.credentialsFile, emit));
      return;
    }

    const service = await openCredentials(ctx.paths.credentialsFile, emit);
    if (service.backend === "file" && service.backendReason) {
      ctx.logger.warn(`credentials: using the file store — ${service.backendReason}`);
    } else {
      ctx.logger.info(`credentials: using the ${service.backend}`);
    }
    ctx.provide("credentials", service);
  },
});
