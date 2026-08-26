# Releasing

Tagging `v*` builds, signs, smoke-tests, and publishes every platform.

```sh
# from a clean tree on main, with CI green
deno task test && deno task check
git tag v0.2.0
git push origin v0.2.0
```

`.github/workflows/release.yml` takes it from there:

1. Build the desktop app for four targets — macOS arm64, macOS x64, Windows x64,
   Linux x64 — with `deno desktop --target`.
2. Build the headless `dist/cobble` binary (`deno task build:server`), which is
   what `--server` mode and the smoke test use.
3. Sign and notarise, where the secrets exist.
4. Smoke-test each binary: boot it, hit the server, assert it serves the UI.
5. Build `manifest.json` for auto-update and publish everything to the release.

`workflow_dispatch` runs the same thing against a tag you name, for a re-run
that does not need a new tag.

## Signing secrets

**Every signing step is skipped when its secret is absent.** A fork, or this
repo before the certificates are in place, still produces working unsigned
builds — they simply raise an OS warning on first open. Add the secrets to the
repository's Actions secrets to switch signing on.

### macOS

| Secret                       | What it is                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `MACOS_CERTIFICATE`          | Developer ID Application `.p12`, base64-encoded (`base64 -i cert.p12 \| pbcopy`) |
| `MACOS_CERTIFICATE_PASSWORD` | The password used when exporting the `.p12`                                      |
| `MACOS_SIGN_IDENTITY`        | The identity string, e.g. `Developer ID Application: Your Name (TEAMID)`         |
| `MACOS_NOTARY_KEY`           | App Store Connect API key, the full `.p8` file contents                          |
| `MACOS_NOTARY_KEY_ID`        | That key's ID (the `XXXXXXXXXX` in `AuthKey_XXXXXXXXXX.p8`)                      |
| `MACOS_NOTARY_ISSUER`        | The issuer UUID from App Store Connect → Keys                                    |

Signing and notarisation are separate gates: the certificate secrets sign the
app, the notary secrets submit it to Apple and staple the ticket. Setting only
the first three gives a signed but un-notarised app, which Gatekeeper still
flags on first open — set all six for a clean install.

Get the certificate from the Apple Developer portal (Certificates → Developer ID
Application), export it from Keychain Access as `.p12`, and generate the notary
key under App Store Connect → Users and Access → Integrations → Keys, with the
**Developer** role.

### Windows

| Secret                         | What it is                                                   |
| ------------------------------ | ------------------------------------------------------------ |
| `WINDOWS_CERTIFICATE`          | Authenticode code-signing certificate `.pfx`, base64-encoded |
| `WINDOWS_CERTIFICATE_PASSWORD` | The `.pfx` password                                          |

Signed with `signtool` and timestamped against DigiCert, so signatures remain
valid after the certificate expires.

### Linux

Nothing to configure. The AppImage is unsigned; distribution integrity comes
from the release checksums in `manifest.json`.

`GITHUB_TOKEN` is provided automatically and needs no setup — the workflow
declares `permissions: contents: write` to publish the release.

## Auto-update

The app checks the release channel configured in `apps/desktop/deno.json`:

```json
"release": {
  "baseUrl": "https://github.com/cobble-app/cobble/releases/latest/download"
}
```

`scripts/make-manifest.ts` builds `manifest.json` from the uploaded artifacts —
version, per-platform filenames, sizes, and SHA-256 checksums. Point `baseUrl`
elsewhere to serve updates from your own host; the manifest format does not
change.

## Version numbers

The version lives in the root `deno.json` and the tag must match it. Bump it in
the same commit that you tag, so a released binary can report a version that
exists in the history.

## Before tagging

```sh
deno fmt --check
deno lint
deno task check
deno task layers
deno task test
deno task e2e          # needs Chromium
deno task build        # the desktop app builds locally
deno task build:server && deno task smoke
```

CI runs all of this except the local build, on all three platforms. The reason
to run it before tagging anyway is that a failed release job leaves a published
tag pointing at nothing.

## If a release fails midway

Artifacts are uploaded per platform, and `publish` only runs when every build
job succeeds — so a partial failure publishes nothing. Fix the cause and re-run
the workflow with `workflow_dispatch` against the same tag. Deleting and
re-pushing a tag also works, but anyone who already fetched it keeps the old
commit; prefer a new patch version once a tag is public.
