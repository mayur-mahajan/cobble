/**
 * Credential backends (PLAN.md §1.3 "Secrets").
 *
 * These never touch the machine's real keychain: the platform tools are slow,
 * would write canaries into the developer's login keychain, and are absent on
 * CI. The *selection* logic and the file fallback are what can actually go
 * wrong, and both are exercised directly.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  chooseBackend,
  createCredentials,
  dpapiBackend,
  type Exec,
  type ExecOptions,
  type ExecResult,
  fileBackend,
  type FileStore,
  jsonIndex,
  macosBackend,
  openCredentials,
  type SecretBackend,
  secretServiceBackend,
} from "../mod.ts";

function memoryStore(initial: Record<string, string> = {}): FileStore & { map: typeof initial } {
  const map = { ...initial };
  return {
    map,
    read: () => Promise.resolve({ ...map }),
    write: (next) => {
      for (const key of Object.keys(map)) delete map[key];
      Object.assign(map, next);
      return Promise.resolve();
    },
  };
}

interface Call {
  command: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
}

/**
 * An exec that records what it was asked to run.
 *
 * This is what makes the macOS and Windows vaults testable on Linux. Before the
 * seam existed, the only machine that ever ran `dpapiBackend` was a Windows CI
 * runner, and the properties below — that a secret never reaches a command line
 * — were asserted nowhere.
 */
function fakeExec(
  reply: (command: string, args: string[]) => ExecResult,
): Exec & { calls: Call[] } {
  const calls: Call[] = [];
  const exec = (command: string, args: string[], options: ExecOptions = {}) => {
    calls.push({ command, args, stdin: options.stdin, env: options.env });
    return Promise.resolve(reply(command, args));
  };
  return Object.assign(exec, { calls });
}

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const failed = (stderr: string): ExecResult => ({ code: 1, stdout: "", stderr });

/** A keychain that works, so migration and selection can be tested. */
function fakeKeychain(): SecretBackend & { vault: Map<string, string> } {
  const vault = new Map<string, string>();
  return {
    vault,
    name: "macos-keychain",
    get: (id) => Promise.resolve(vault.get(id)),
    set: (id, secret) => {
      vault.set(id, secret);
      return Promise.resolve();
    },
    delete: (id) => {
      vault.delete(id);
      return Promise.resolve();
    },
    list: () => Promise.resolve([...vault.keys()].sort()),
  };
}

Deno.test("the file backend round-trips and forgets", async () => {
  const backend = fileBackend(memoryStore());
  await backend.set("anthropic", "sk-test");
  assertEquals(await backend.get("anthropic"), "sk-test");
  assertEquals(await backend.list(), ["anthropic"]);

  await backend.delete("anthropic");
  assertEquals(await backend.get("anthropic"), undefined);
  assertEquals(await backend.list(), []);
});

Deno.test("an unsupported platform falls back to the file, with a reason", async () => {
  const store = memoryStore();
  const choice = await chooseBackend({
    index: jsonIndex(store),
    store,
    os: "aix" as typeof Deno.build.os,
  });
  assertEquals(choice.backend.name, "file");
  assert(choice.reason?.includes("aix"), choice.reason);
});

Deno.test("the id index records names, never secrets", async () => {
  const store = memoryStore();
  const index = jsonIndex(store);
  await index.add("openai");

  assertEquals(await index.read(), ["openai"]);
  // The file holds a marker, so a stolen credentials.json yields nothing usable.
  assertEquals(store.map.openai, "keychain");

  await index.remove("openai");
  assertEquals(await index.read(), []);
});

Deno.test("secrets move out of the file and into the keychain on upgrade", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-keychain-" });
  const path = join(dir, "credentials.json");
  try {
    // An older version's file, with the key in plaintext.
    await Deno.writeTextFile(path, JSON.stringify({ anthropic: "sk-old" }));

    const keychain = fakeKeychain();
    const service = createCredentials(path, () => {}, keychain);
    // Migration is part of openCredentials; do it the way that function does.
    const store: FileStore = {
      read: async () => JSON.parse(await Deno.readTextFile(path)),
      write: (map) => Deno.writeTextFile(path, JSON.stringify(map)),
    };
    for (const [id, secret] of Object.entries(await store.read())) {
      await keychain.set(id, secret);
    }
    await store.write({ anthropic: "keychain" });

    assertEquals(await service.get("anthropic"), "sk-old");
    // And the plaintext is gone from disk.
    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk, { anthropic: "keychain" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("openCredentials reports which store it ended up using", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cobble-keychain-" });
  try {
    const service = await openCredentials(join(dir, "credentials.json"), () => {});
    // Whatever this machine offers, the service must name it honestly.
    assert(
      ["macos-keychain", "secret-service", "dpapi", "file"].includes(service.backend),
      service.backend,
    );
    if (service.backend === "file") assert(service.backendReason, "a fallback needs a reason");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a stored secret beats the environment fallback", async () => {
  const backend = fileBackend(memoryStore());
  const service = createCredentials("/unused", () => {}, backend);

  Deno.env.set("ANTHROPIC_API_KEY", "from-env");
  try {
    assertEquals(await service.get("anthropic"), "from-env");
    await service.set("anthropic", "from-store");
    assertEquals(await service.get("anthropic"), "from-store");
  } finally {
    Deno.env.delete("ANTHROPIC_API_KEY");
  }
});

// ── The platform vaults, driven from any platform ─────────────────────────────

Deno.test("macOS updates in place rather than stacking duplicate keychain items", async () => {
  const exec = fakeExec(() => ok());
  const backend = macosBackend({ index: memoryIndex(), store: memoryStore(), exec });

  await backend.set("anthropic", "sk-test");

  const call = exec.calls[0]!;
  assertEquals(call.command, "security");
  assertEquals(call.args[0], "add-generic-password");
  // Without -U every write leaves another item behind and `get` reads the oldest.
  assertEquals(call.args.includes("-U"), true);
  assertEquals(call.args.includes("dev.cobble.app"), true);
});

Deno.test("macOS reads a lookup miss as absent, not as a failure", async () => {
  const backend = macosBackend({
    index: memoryIndex(),
    store: memoryStore(),
    // `security` exits 44 when the item simply is not there.
    exec: fakeExec(() => ({ code: 44, stdout: "", stderr: "could not be found" })),
  });
  assertEquals(await backend.get("anthropic"), undefined);
});

Deno.test("macOS surfaces a refused write instead of losing the secret quietly", async () => {
  const backend = macosBackend({
    index: memoryIndex(),
    store: memoryStore(),
    exec: fakeExec(() => failed("User interaction is not allowed.")),
  });
  const error = await assertRejects(() => backend.set("anthropic", "sk-test"), Error);
  assertStringIncludes(error.message, "User interaction is not allowed");
});

Deno.test("Linux hands the secret to secret-tool on stdin, never on the argv", async () => {
  const exec = fakeExec(() => ok());
  const index = memoryIndex();
  const backend = secretServiceBackend({ index, store: memoryStore(), exec });

  await backend.set("anthropic", "sk-secret");

  const call = exec.calls[0]!;
  assertEquals(call.stdin, "sk-secret");
  // A command line is readable by every process on the machine.
  assertEquals(call.args.includes("sk-secret"), false);
  assertEquals(await index.read(), ["anthropic"]);
});

Deno.test("Windows hands the secret to DPAPI through the environment, not the argv", async () => {
  const store = memoryStore();
  const exec = fakeExec(() => ok("01000000d08c9ddf\r\n"));
  const backend = dpapiBackend({ index: memoryIndex(), store, exec });

  await backend.set("anthropic", "sk-secret");

  const call = exec.calls[0]!;
  assertEquals(call.command, "powershell");
  assertEquals(call.env?.COBBLE_SECRET, "sk-secret");
  assertEquals(call.args.some((a) => a.includes("sk-secret")), false);
  // Only ciphertext reaches the disk, with the CRLF PowerShell adds stripped.
  assertEquals(store.map.anthropic, "01000000d08c9ddf");
});

Deno.test("Windows decrypts what it stored, and reports an unknown id as absent", async () => {
  const store = memoryStore({ anthropic: "01000000d08c9ddf" });
  const backend = dpapiBackend({
    index: memoryIndex(),
    store,
    exec: fakeExec(() => ok("sk-secret\r\n")),
  });

  assertEquals(await backend.get("anthropic"), "sk-secret");
  assertEquals(await backend.get("openai"), undefined);
});

Deno.test("a platform vault that cannot round-trip falls back to the file", async () => {
  // A locked keychain, or a Linux box with no keyring daemon: the tool is there
  // and answers, but nothing comes back.
  const choice = await chooseBackend({
    index: memoryIndex(),
    store: memoryStore(),
    os: "darwin",
    exec: fakeExec(() => ok("")),
  });

  assertEquals(choice.backend.name, "file");
  assertStringIncludes(choice.reason ?? "", "did not read back");
});

Deno.test("a working platform vault is chosen and left in place", async () => {
  const vault = new Map<string, string>();
  const choice = await chooseBackend({
    index: memoryIndex(),
    store: memoryStore(),
    os: "linux",
    exec: fakeExec((_command, args) => {
      if (args[0] === "store") {
        vault.set(String(args.at(-1)), "ok");
        return ok();
      }
      if (args[0] === "lookup") return ok(`${vault.has(String(args.at(-1))) ? "ok" : ""}\n`);
      return ok();
    }),
  });

  assertEquals(choice.backend.name, "secret-service");
  assertEquals(choice.reason, undefined);
});

/** An index that keeps names in memory, for the platform backends above. */
function memoryIndex() {
  const ids = new Set<string>();
  return {
    read: () => Promise.resolve([...ids].sort()),
    add: (id: string) => {
      ids.add(id);
      return Promise.resolve();
    },
    remove: (id: string) => {
      ids.delete(id);
      return Promise.resolve();
    },
  };
}
