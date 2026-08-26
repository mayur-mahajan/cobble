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
 */

const SERVICE = "dev.cobble.app";

export interface SecretBackend {
  readonly name: "macos-keychain" | "secret-service" | "dpapi" | "file";
  get(id: string): Promise<string | undefined>;
  set(id: string, secret: string): Promise<void>;
  delete(id: string): Promise<void>;
  /**
   * Ids the backend holds. Keychains are not enumerable by service on every
   * platform, so the *index* of known ids is kept alongside; the secrets
   * themselves never touch disk.
   */
  list(): Promise<string[]>;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  command: string,
  args: string[],
  options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<Run> {
  const { stdin, env } = options;
  const child = new Deno.Command(command, {
    args,
    env,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }

  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

/* ── macOS ────────────────────────────────────────────────────────────────── */

function macosBackend(index: Index): SecretBackend {
  return {
    name: "macos-keychain",
    async get(id) {
      // `-w` prints the password alone; a miss is exit 44, not an error.
      const result = await run("security", [
        "find-generic-password",
        "-s",
        SERVICE,
        "-a",
        id,
        "-w",
      ]);
      if (result.code !== 0) return undefined;
      return result.stdout.replace(/\n$/, "") || undefined;
    },
    async set(id, secret) {
      // `-U` updates in place rather than stacking duplicate items. `security`
      // has no way to take the password on stdin, so it goes on the argv for
      // the lifetime of one exec — the same exposure every macOS tool has here.
      const result = await run("security", [
        "add-generic-password",
        "-U",
        "-s",
        SERVICE,
        "-a",
        id,
        "-w",
        secret,
      ]);
      if (result.code !== 0) throw new Error(`keychain write failed: ${result.stderr.trim()}`);
      await index.add(id);
    },
    async delete(id) {
      await run("security", ["delete-generic-password", "-s", SERVICE, "-a", id]);
      await index.remove(id);
    },
    list: () => index.read(),
  };
}

/* ── Linux ────────────────────────────────────────────────────────────────── */

function secretServiceBackend(index: Index): SecretBackend {
  return {
    name: "secret-service",
    async get(id) {
      const result = await run("secret-tool", ["lookup", "service", SERVICE, "account", id]);
      if (result.code !== 0) return undefined;
      return result.stdout.replace(/\n$/, "") || undefined;
    },
    async set(id, secret) {
      const result = await run(
        "secret-tool",
        ["store", "--label", `Cobble ${id}`, "service", SERVICE, "account", id],
        { stdin: secret },
      );
      if (result.code !== 0) throw new Error(`keyring write failed: ${result.stderr.trim()}`);
      await index.add(id);
    },
    async delete(id) {
      await run("secret-tool", ["clear", "service", SERVICE, "account", id]);
      await index.remove(id);
    },
    list: () => index.read(),
  };
}

/* ── Windows ──────────────────────────────────────────────────────────────── */

/**
 * DPAPI through PowerShell. The ciphertext is bound to the Windows user
 * account, so the file is useless if copied off the machine — which is the
 * property the plain JSON file lacked.
 */
function dpapiBackend(index: Index, store: FileStore): SecretBackend {
  const ps = (script: string, env?: Record<string, string>) =>
    run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { env });

  return {
    name: "dpapi",
    async get(id) {
      const cipher = (await store.read())[id];
      if (!cipher) return undefined;
      const result = await ps(
        `$s = '${cipher}' | ConvertTo-SecureString; ` +
          `[Runtime.InteropServices.Marshal]::PtrToStringAuto(` +
          `[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))`,
      );
      if (result.code !== 0) return undefined;
      return result.stdout.replace(/\r?\n$/, "") || undefined;
    },
    async set(id, secret) {
      // Handed over as an environment variable, not an argument: a command line
      // is visible to every process on the machine.
      const result = await ps(
        `ConvertTo-SecureString -String $env:COBBLE_SECRET -AsPlainText -Force | ` +
          `ConvertFrom-SecureString`,
        { COBBLE_SECRET: secret },
      );
      if (result.code !== 0) throw new Error(`DPAPI failed: ${result.stderr.trim()}`);
      const map = await store.read();
      map[id] = result.stdout.replace(/\r?\n$/, "");
      await store.write(map);
      await index.add(id);
    },
    async delete(id) {
      const map = await store.read();
      delete map[id];
      await store.write(map);
      await index.remove(id);
    },
    list: () => index.read(),
  };
}

/* ── File fallback ────────────────────────────────────────────────────────── */

export interface FileStore {
  read(): Promise<Record<string, string>>;
  write(map: Record<string, string>): Promise<void>;
}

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
export interface Index {
  read(): Promise<string[]>;
  add(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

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
  options: { index: Index; store: FileStore; os?: typeof Deno.build.os },
): Promise<BackendChoice> {
  const os = options.os ?? Deno.build.os;
  const candidate = os === "darwin"
    ? macosBackend(options.index)
    : os === "linux"
    ? secretServiceBackend(options.index)
    : os === "windows"
    ? dpapiBackend(options.index, options.store)
    : undefined;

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
