/**
 * Which vault a platform gets.
 *
 * The registry is the only place that maps an OS name to a backend;
 * `chooseBackend` in keychain.ts holds the probe every platform shares.
 */

import type { KeychainDeps, SecretBackend } from "./backend.ts";
import { macosBackend } from "./macos.ts";
import { secretServiceBackend } from "./linux.ts";
import { dpapiBackend } from "./windows.ts";

const BACKENDS: Partial<Record<typeof Deno.build.os, (deps: KeychainDeps) => SecretBackend>> = {
  darwin: macosBackend,
  linux: secretServiceBackend,
  windows: dpapiBackend,
};

/** The platform vault for `os`, or undefined where Cobble knows of none. */
export function keychainFor(
  os: typeof Deno.build.os,
  deps: KeychainDeps,
): SecretBackend | undefined {
  return BACKENDS[os]?.(deps);
}

export { dpapiBackend, macosBackend, secretServiceBackend };
export {
  type FileStore,
  type Index,
  type KeychainDeps,
  type SecretBackend,
  SERVICE,
} from "./backend.ts";
