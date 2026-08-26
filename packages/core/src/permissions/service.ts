/**
 * PermissionService (PLAN.md §7.3).
 *
 * `check` is pure policy. `request` parks the turn until a UI (or an automatic
 * answerer, in headless runs) responds — there is no timeout; abort still works.
 */

import { ulid } from "@std/ulid";
import type { Disposer } from "@cobble/kernel";
import type { PermissionRule } from "../settings.ts";
import {
  evaluateMode,
  evaluateRules,
  generalizeSpecifier,
  type PermissionAction,
  type PermissionMode,
} from "./rules.ts";

export type PermissionDecision = "allow-once" | "allow-always" | "deny";

export interface PermissionCheck {
  toolName: string;
  specifier?: string;
  readOnly: boolean;
  /** The tool writes to the filesystem (drives `acceptEdits`). */
  isEdit?: boolean;
  withinCwd?: boolean;
}

export interface PermissionRequest {
  toolName: string;
  specifier?: string;
  /** Plain-language action summary shown to the human. */
  summary: string;
  args: unknown;
  sessionId: string;
  /**
   * The call awaiting approval, so a UI can point at exactly that card rather
   * than guessing from the tool name and arguments.
   */
  toolCallId?: string;
}

export interface PendingPermission extends PermissionRequest {
  permId: string;
  /** The rule "Always allow" would persist, for the button caption. */
  generalized: PermissionRule;
}

export interface PermissionService {
  check(
    toolName: string,
    specifier: string | undefined,
    meta: { readOnly: boolean; isEdit?: boolean; withinCwd?: boolean },
  ): PermissionAction;
  request(req: PermissionRequest): Promise<PermissionDecision>;
  /** Answer a pending request (the app layer routes UI answers here). */
  answer(permId: string, decision: PermissionDecision): boolean;
  pending(): PendingPermission[];
  /**
   * Release parked requests as denied — the person aborted the turn. Scoped to
   * one session, or all of them on shutdown. Returns how many.
   */
  cancel(sessionId?: string): number;
  addRule(rule: PermissionRule, scope: "session" | "persistent"): Disposer;
  rules(): PermissionRule[];
  mode(): PermissionMode;
  /** Force a mode for this process (autonomous cron runs use `readOnly`). */
  setModeOverride(mode: PermissionMode | undefined): void;
  /**
   * Install an automatic answerer. Used by headless runs and by the cron
   * scheduler, where an `ask` must resolve without a human (§8.5).
   */
  setAutoAnswer(fn: ((req: PendingPermission) => PermissionDecision | undefined) | undefined): void;
}

export interface PermissionServiceDeps {
  getMode(): PermissionMode;
  getRules(): PermissionRule[];
  persistRule(rule: PermissionRule): Promise<void>;
  onPending(pending: PendingPermission): void;
  onResolved(pending: PendingPermission, decision: PermissionDecision): void;
}

export class Permissions implements PermissionService {
  private readonly deps: PermissionServiceDeps;
  private sessionRules: PermissionRule[] = [];
  private modeOverride: PermissionMode | undefined;
  private autoAnswer: ((req: PendingPermission) => PermissionDecision | undefined) | undefined;
  private readonly waiting = new Map<
    string,
    { request: PendingPermission; resolve: (d: PermissionDecision) => void }
  >();

  constructor(deps: PermissionServiceDeps) {
    this.deps = deps;
  }

  mode(): PermissionMode {
    return this.modeOverride ?? this.deps.getMode();
  }

  setModeOverride(mode: PermissionMode | undefined): void {
    this.modeOverride = mode;
  }

  setAutoAnswer(
    fn: ((req: PendingPermission) => PermissionDecision | undefined) | undefined,
  ): void {
    this.autoAnswer = fn;
  }

  rules(): PermissionRule[] {
    return [...this.sessionRules, ...this.deps.getRules()];
  }

  check(
    toolName: string,
    specifier: string | undefined,
    meta: { readOnly: boolean; isEdit?: boolean; withinCwd?: boolean },
  ): PermissionAction {
    const explicit = evaluateRules(this.rules(), toolName, specifier);
    if (explicit) return explicit;
    return evaluateMode({
      mode: this.mode(),
      readOnly: meta.readOnly,
      isEdit: meta.isEdit ?? false,
      withinCwd: meta.withinCwd ?? false,
    });
  }

  request(req: PermissionRequest): Promise<PermissionDecision> {
    const permId = ulid();
    const pending: PendingPermission = {
      ...req,
      permId,
      generalized: generalizeSpecifier(req.toolName, req.specifier),
    };

    const automatic = this.autoAnswer?.(pending);
    if (automatic) {
      this.deps.onPending(pending);
      this.applyAlways(pending, automatic);
      this.deps.onResolved(pending, automatic);
      return Promise.resolve(automatic);
    }

    return new Promise<PermissionDecision>((resolve) => {
      this.waiting.set(permId, { request: pending, resolve });
      this.deps.onPending(pending);
    });
  }

  answer(permId: string, decision: PermissionDecision): boolean {
    const entry = this.waiting.get(permId);
    if (!entry) return false;
    this.waiting.delete(permId);
    this.applyAlways(entry.request, decision);
    this.deps.onResolved(entry.request, decision);
    entry.resolve(decision);
    return true;
  }

  pending(): PendingPermission[] {
    return [...this.waiting.values()].map((entry) => entry.request);
  }

  private applyAlways(request: PendingPermission, decision: PermissionDecision): void {
    if (decision !== "allow-always") return;
    void this.deps.persistRule(request.generalized);
  }

  addRule(rule: PermissionRule, scope: "session" | "persistent"): Disposer {
    if (scope === "persistent") {
      void this.deps.persistRule(rule);
      // Persistent rules live in settings; there is no meaningful local undo.
      return () => {};
    }
    this.sessionRules.unshift(rule);
    let armed = true;
    return () => {
      if (!armed) return;
      armed = false;
      const i = this.sessionRules.indexOf(rule);
      if (i >= 0) this.sessionRules.splice(i, 1);
    };
  }

  /**
   * Reject everything still parked for a session.
   *
   * A denial is the only safe reading of an abort: the person stopped the turn
   * rather than approving it, and a tool must not run on the strength of a
   * question nobody answered.
   */
  cancel(sessionId?: string): number {
    let released = 0;
    for (const [permId, entry] of this.waiting) {
      if (sessionId && entry.request.sessionId !== sessionId) continue;
      this.waiting.delete(permId);
      this.deps.onResolved(entry.request, "deny");
      entry.resolve("deny");
      released++;
    }
    return released;
  }

  /** Everything, everywhere — shutdown. */
  cancelAll(reason: PermissionDecision = "deny"): void {
    for (const [permId, entry] of this.waiting) {
      this.waiting.delete(permId);
      entry.resolve(reason);
    }
  }
}
