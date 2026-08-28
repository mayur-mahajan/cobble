/**
 * The secret-store contract (PLAN.md §1.3 "Secrets").
 *
 * One interface, four implementations: three that drive a platform's own vault
 * and one plain file for when none of them work. The platform three live beside
 * this file; the file backend and the selection logic are shared, and live in
 * `src/keychain.ts`.
 */

import type { Exec } from "../exec.ts";

/** The keychain service name every backend files its items under. */
export const SERVICE = "dev.cobble.app";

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

export interface FileStore {
  read(): Promise<Record<string, string>>;
  write(map: Record<string, string>): Promise<void>;
}

export interface Index {
  read(): Promise<string[]>;
  add(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

/**
 * What every platform backend is built from.
 *
 * All three take the same shape even though only Windows needs `store`: a
 * uniform dependency makes the registry a lookup rather than a switch, and
 * `exec` is the seam that lets any of them be driven from any platform.
 */
export interface KeychainDeps {
  index: Index;
  store: FileStore;
  exec: Exec;
}
