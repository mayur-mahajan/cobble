/**
 * Windows: DPAPI through PowerShell.
 *
 * The ciphertext is bound to the Windows user account, so the file is useless
 * if copied off the machine — which is the property the plain JSON file lacked.
 * The store holds ciphertext only; the index holds names.
 */

import type { ExecOptions } from "../exec.ts";
import type { KeychainDeps, SecretBackend } from "./backend.ts";

export function dpapiBackend({ index, store, exec }: KeychainDeps): SecretBackend {
  const ps = (script: string, options?: ExecOptions) =>
    exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], options);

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
        { env: { COBBLE_SECRET: secret } },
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
