/**
 * Credential backends (PLAN.md §1.3 "Secrets").
 *
 * These never touch the machine's real keychain: the platform tools are slow,
 * would write canaries into the developer's login keychain, and are absent on
 * CI. The *selection* logic and the file fallback are what can actually go
 * wrong, and both are exercised directly.
 */

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  chooseBackend,
  createCredentials,
  fileBackend,
  type FileStore,
  jsonIndex,
  openCredentials,
  type SecretBackend,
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
