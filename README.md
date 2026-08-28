<img src="apps/desktop/icons/icon.svg" alt="" width="72" height="72" align="left" />

# Cobble

A desktop agent harness. One chat window, real tools, and a plugin kernel small
enough to read in a sitting — everything above the kernel is a plugin, including
the parts you would normally call "the app".

Cobble talks to Anthropic, OpenAI, Google, and any OpenAI-compatible endpoint;
runs tools on your machine behind a permission model you can see; and keeps every
session as plain JSONL you can read with `cat`.

![Cobble](docs/screenshot.png)

<!-- Regenerate with `deno task screenshot`: it boots the real app against a
     scripted mock provider and photographs what it rendered. -->

## Install

**From a release.** Download the build for your platform from the
[releases page](https://github.com/cobble-app/cobble/releases/latest) — `.dmg`
on macOS, `.msi` on Windows, `.AppImage` on Linux — and open it. The app
self-updates from the same channel.

**From source.** Requires [Deno](https://deno.com) 2.9.5 or newer.

```sh
git clone https://github.com/cobble-app/cobble
cd cobble
deno task build          # the desktop app for this platform
deno task build:server   # produces ./dist/cobble (headless, --server mode)
```

`deno task build` writes whatever `desktop.output` in
[`apps/desktop/deno.json`](apps/desktop/deno.json) names for the host — the
extension picks the format, so `Cobble.app` on macOS, `Cobble.msi` on Windows,
`Cobble.AppImage` on Linux.

**Linux: NVIDIA on Wayland.** The window is WebKitGTK, which on a Wayland
session with NVIDIA's proprietary driver can fail at startup with
`Error 71 (Protocol error) dispatching to Wayland display`. That is an
explicit-sync bug in the layers below the app rather than a Cobble setting;
launch with that path disabled:

```sh
__NV_DISABLE_EXPLICIT_SYNC=1 ./Cobble.AppImage   # from a release
__NV_DISABLE_EXPLICIT_SYNC=1 deno task dev       # from source
```

Only that combination is affected — AMD, Intel, and X11 sessions need nothing.

## Quickstart

```sh
deno task dev            # desktop shell with hot reload
deno task dev:server     # headless: serves the same UI at http://127.0.0.1:<port>
```

1. Open **Settings → Providers** and paste an API key. Keys are written to
   `~/.cobble/credentials.json` with mode `0600` and are never echoed back —
   the UI shows only whether one is set.
2. Pick a model in the composer's model button, or leave the profile's default.
3. Type. The first tool call that touches your filesystem raises a permission
   card; **Allow always** writes a rule you can inspect and revoke in Settings.

Everything the agent did is on disk:

```sh
ls ~/.cobble/sessions/          # one JSONL file per session
tail -f ~/.cobble/sessions/*.jsonl
```

### Slash commands

Type `/` in the composer. `/help` lists everything registered right now,
including commands that skills, extensions, and MCP servers contributed.

| Command                                               | What it does                             |
| ----------------------------------------------------- | ---------------------------------------- |
| `/model <provider/model>`                             | Switch models mid-session (recorded)     |
| `/compact [instructions]`                             | Summarise the thread and continue        |
| `/session list \| new \| resume \| delete \| reindex` | Session management                       |
| `/skill list \| show \| new`                          | Skills, and scaffolding a new one        |
| `/agent list \| use \| show`                          | Agent profiles                           |
| `/extension list \| new \| reload`                    | Local extensions                         |
| `/cron list \| add \| remove`                         | Scheduled prompts                        |
| `/cost`                                               | Token and dollar totals for this session |

## Where things live

```
~/.cobble/
  settings.json       preferences; hot-reloaded on change
  credentials.json    API keys, mode 0600
  mcp.json            MCP server definitions
  models.yaml         optional overrides for the bundled model catalog
  AGENTS.md           global instructions prepended to every profile
  sessions/           <ulid>.jsonl — the source of truth
  skills/             SKILL.md directories (docs/skill-format.md)
  agents/             agent.yml + prompt.md (docs/profile-format.md)
  extensions/         local plugins (docs/extension-api.md)
  kv.db               derived index; safe to delete, rebuilt by /session reindex
```

Set `COBBLE_HOME` to move all of it.

## Extending

Cobble has four extension points, in increasing order of power:

| You want to                                           | Use                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------- |
| Teach the agent a procedure                           | A **skill** — [docs/skill-format.md](docs/skill-format.md)              |
| Give it a different personality, model, or tool scope | An **agent profile** — [docs/profile-format.md](docs/profile-format.md) |
| Connect an existing tool server                       | **MCP** — add it to `~/.cobble/mcp.json`                                |
| Add tools, commands, or hooks in code                 | An **extension** — [docs/extension-api.md](docs/extension-api.md)       |

The seams all of these attach to are catalogued in
[docs/architecture.md](docs/architecture.md).

## Development

```sh
deno task test        # every package
deno task check       # type check the workspace
deno task layers      # layer discipline (no package reaches above itself)
deno task e2e         # browser scenarios (skipped where Chromium is absent)
deno task contrast    # theme contrast budget
deno task smoke       # boot the compiled binary and assert it serves
```

`deno fmt --check && deno lint && deno task check && deno task test` is what CI
runs on macOS, Linux, and Windows; the browser suite runs once on Linux.

## Privacy

Nothing leaves the machine except the model requests you make. Telemetry is off
unless you set `OTEL_DENO=1` with an endpoint _and_ enable
`settings.telemetry.enabled` — both, not either.

Extensions run in-process with the app's permissions in v1; install ones you
trust. See the security note in [docs/extension-api.md](docs/extension-api.md).

## Licence

MIT.
