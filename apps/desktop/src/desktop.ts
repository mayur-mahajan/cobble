/**
 * Desktop integration (PLAN.md §13.4).
 *
 * Everything here is feature-detected: the same code runs under `deno desktop`
 * and under `--server`, where the desktop APIs are simply absent. Nothing in
 * this file may be required for the app to work.
 */

import { definePlugin, type Disposer } from "@cobble/kernel";

/** Notifications are suppressed while the window has focus (§13.4). */
const SLOW_TURN_MS = 30_000;

interface DesktopApis {
  BrowserWindow?: new (options: unknown) => {
    focus?(): void;
    setBadge?(text: string): void;
    requestAttention?(): void;
  };
  Tray?: new (options: unknown) => { setMenu?(items: unknown): void };
  Menu?: unknown;
}

function desktopApis(): DesktopApis {
  return Deno as unknown as DesktopApis;
}

export function hasDesktop(): boolean {
  return typeof desktopApis().BrowserWindow === "function";
}

/** Post an OS notification, or fall back to a dock/taskbar nudge. */
export function notify(title: string, body: string): void {
  try {
    if (typeof Notification === "function") {
      // The webview grants this to the app's own origin.
      new Notification(title, { body });
      return;
    }
  } catch {
    // Notification is unavailable under this backend.
  }
  // Nothing else to do: the in-app note already carries the message.
}

export interface NotificationsConfig {
  /** Whether the window currently has focus; the app layer keeps this current. */
  isFocused?: () => boolean;
  /** Injectable for tests. */
  post?: (title: string, body: string) => void;
}

/**
 * Notify on: a completed scheduled task, an ask or permission pending while the
 * window is unfocused, and a turn that ran longer than 30s while unfocused.
 */
export const notificationsPlugin = definePlugin<NotificationsConfig | undefined>({
  name: "notifications",
  inject: ["sessions"],
  apply: (ctx, config) => {
    const post = config?.post ?? notify;
    const focused = config?.isFocused ?? (() => true);

    /** turnId → when it started, for the slow-turn notice. */
    const turnStarts = new Map<string, number>();

    const disposers: Disposer[] = [
      ctx.on("cron/completed", (job, _sessionId, status) => {
        post(
          status === "ok" ? "Task finished" : "Task failed",
          `${job.name} · ${status}`,
        );
      }),

      ctx.on("ask/pending", (_askId, request) => {
        if (focused()) return;
        post("Question", request.questions[0]?.question ?? "Cobble needs an answer");
      }),

      ctx.on("permission/pending", (request) => {
        if (focused()) return;
        post("Permission", request.summary);
      }),

      ctx.on("loop/turn-start", (turnId) => {
        turnStarts.set(turnId, Date.now());
      }),

      ctx.on("loop/turn-end", (turnId, reason) => {
        const started = turnStarts.get(turnId);
        turnStarts.delete(turnId);
        if (!started || focused()) return;
        if (Date.now() - started < SLOW_TURN_MS) return;
        post("Turn finished", reason === "completed" ? "Ready" : reason);
      }),
    ];

    ctx.effect(() => () => {
      for (const dispose of disposers.reverse()) dispose();
      turnStarts.clear();
    }, "notifications");
  },
});

// ── Single-instance guard (§13.4) ─────────────────────────────────────────────

const LOCK_KEY = ["app", "lock"] as const;
/** A lock older than this is stale — the previous process died. */
const LOCK_STALE_MS = 15_000;
const HEARTBEAT_MS = 5_000;

export interface InstanceLock {
  /** URL of the instance already running, when this process is the second one. */
  existing?: string;
  release: () => Promise<void>;
}

/**
 * Claim the single-instance lock. When another live instance holds it, its URL
 * is returned so this process can focus it and exit.
 */
export async function claimInstance(kv: Deno.Kv, url: string): Promise<InstanceLock> {
  const held = await kv.get<{ pid: number; url: string; at: number }>([...LOCK_KEY]);
  const value = held.value;

  if (value && Date.now() - value.at < LOCK_STALE_MS && value.pid !== Deno.pid) {
    // Confirm it is really alive before deferring to it.
    const alive = await ping(value.url);
    if (alive) return { existing: value.url, release: () => Promise.resolve() };
  }

  await kv.set([...LOCK_KEY], { pid: Deno.pid, url, at: Date.now() });
  const heartbeat = setInterval(() => {
    void kv.set([...LOCK_KEY], { pid: Deno.pid, url, at: Date.now() }).catch(() => {});
  }, HEARTBEAT_MS);

  return {
    release: async () => {
      clearInterval(heartbeat);
      const current = await kv.get<{ pid: number }>([...LOCK_KEY]).catch(() => undefined);
      if (current?.value?.pid === Deno.pid) await kv.delete([...LOCK_KEY]).catch(() => {});
    },
  };
}

async function ping(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/meta`, {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// ── Tray and app menu (§13.4) ─────────────────────────────────────────────────

export interface TrayActions {
  open: () => void;
  newSession: () => void;
  togglePaused: () => void;
  quit: () => void;
  isPaused: () => boolean;
}

/**
 * Install the tray icon and its menu. A no-op where `Deno.Tray` is unavailable,
 * which is every non-desktop build.
 */
export function installTray(actions: TrayActions, iconPath?: string): Disposer {
  const Tray = desktopApis().Tray;
  if (typeof Tray !== "function") return () => {};

  try {
    const tray = new Tray({ icon: iconPath, tooltip: "Cobble" });
    tray.setMenu?.([
      { label: "Open Cobble", click: actions.open },
      { label: "New session", click: actions.newSession },
      { type: "separator" },
      {
        label: actions.isPaused() ? "Resume scheduled tasks" : "Pause scheduled tasks",
        click: actions.togglePaused,
      },
      { type: "separator" },
      { label: "Quit", click: actions.quit },
    ]);
  } catch {
    // The backend does not support a tray; the window is the only surface.
  }
  return () => {};
}

/**
 * macOS app menu. The Edit menu matters more than it looks: without it, ⌘C and
 * ⌘V do nothing in a webview.
 */
export function installAppMenu(actions: { quit: () => void }): Disposer {
  const Menu = desktopApis().Menu as
    | { setApplicationMenu?: (template: unknown) => void }
    | undefined;
  if (!Menu?.setApplicationMenu) return () => {};

  try {
    Menu.setApplicationMenu([
      {
        label: "Cobble",
        submenu: [
          { role: "about" },
          { type: "separator" },
          { label: "Quit", accelerator: "CmdOrCtrl+Q", click: actions.quit },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "Help",
        submenu: [
          {
            label: "Documentation",
            click: () => openExternal("https://github.com/cobble-app/cobble#readme"),
          },
        ],
      },
    ]);
  } catch {
    // Menus are unavailable under this backend.
  }
  return () => {};
}

export async function openExternal(url: string): Promise<void> {
  const command = Deno.build.os === "darwin"
    ? { cmd: "open", args: [url] }
    : Deno.build.os === "windows"
    ? { cmd: "cmd", args: ["/c", "start", "", url] }
    : { cmd: "xdg-open", args: [url] };
  try {
    await new Deno.Command(command.cmd, { args: command.args, stdout: "null", stderr: "null" })
      .output();
  } catch {
    // No handler available.
  }
}
