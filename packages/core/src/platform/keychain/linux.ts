/** Linux: `secret-tool` talks to the Secret Service (GNOME Keyring, KWallet). */

import { type KeychainDeps, type SecretBackend, SERVICE } from "./backend.ts";

export function secretServiceBackend({ index, exec }: KeychainDeps): SecretBackend {
  return {
    name: "secret-service",
    async get(id) {
      const result = await exec("secret-tool", ["lookup", "service", SERVICE, "account", id]);
      if (result.code !== 0) return undefined;
      return result.stdout.replace(/\n$/, "") || undefined;
    },
    async set(id, secret) {
      const result = await exec(
        "secret-tool",
        ["store", "--label", `Cobble ${id}`, "service", SERVICE, "account", id],
        { stdin: secret },
      );
      if (result.code !== 0) throw new Error(`keyring write failed: ${result.stderr.trim()}`);
      await index.add(id);
    },
    async delete(id) {
      await exec("secret-tool", ["clear", "service", SERVICE, "account", id]);
      await index.remove(id);
    },
    list: () => index.read(),
  };
}
