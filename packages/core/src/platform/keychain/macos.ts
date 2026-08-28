/** macOS: `security` stores items in the login keychain. */

import { type KeychainDeps, type SecretBackend, SERVICE } from "./backend.ts";

export function macosBackend({ index, exec }: KeychainDeps): SecretBackend {
  return {
    name: "macos-keychain",
    async get(id) {
      // `-w` prints the password alone; a miss is exit 44, not an error.
      const result = await exec("security", [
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
      const result = await exec("security", [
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
      await exec("security", ["delete-generic-password", "-s", SERVICE, "-a", id]);
      await index.remove(id);
    },
    list: () => index.read(),
  };
}
