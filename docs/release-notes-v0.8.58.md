# LimitScope v0.8.58 — Release Notes

A hardening and cleanup release: dependency updates, a smaller webview permission set, one shared bounded HTTP reader, and launch-path hardening for the helper CLIs. No new features and no visual changes.

## Changes

- **Dependencies updated within the existing semver ranges.** rustls 0.23.49, rustls-webpki 0.103.17, serde_json 1.0.157, url 2.5.9, cookie 0.18.4, tokio 1.55, webpki-root-certs 1.0.12, and rusqlite 0.41.1, which bundles SQLite 3.54. `cargo audit` went from 19 findings to 7, and every remaining one is listed with its reason in `docs/accepted-advisories.md` and enforced by the new audit workflow (below). The updater plugin stays at 2.13.0: its Windows feed ships an NSIS installer executable, not a zip archive, so the zip-related advisories do not apply to this app's update path; the reasoning is recorded next to each accepted advisory.

- **The pre-rename installer migration is removed.** Upgrades straight from version 0.4 or older are no longer supported: installers no longer detect, redirect or silently uninstall a pre-rename install. Anyone still on 0.4 or older should uninstall the old product first, then install v0.8.58. Updates between LimitScope-branded versions are unchanged, including the autostart entry, which keeps pointing at the new install directory.

- **The locate ripple's overlay window is now created and destroyed by Rust commands.** The floating bar asks two narrow commands (`show_locate_ripple`, `close_locate_ripple`) with a validated on-screen rectangle; the commands fix the window's label prefix, page URL, geometry bounds and lifetime, and own the self-destruction timer. The floating window no longer holds the webview window-creation or window-destroy permissions. The ripple looks and behaves exactly as before: click-through, focusless, always-on-top, same timing, same multi-monitor geometry.

- **One shared bounded HTTP body reader for every provider and wallet response.** All adapters now read response bodies through a single reader capped at 256 KiB — generous headroom over the largest known payload (Codex credit details, itself parse-bounded at 128 KiB) while capping what one in-flight response can hold in memory. An oversized body is a structured error, never a truncated parse; existing error messages are unchanged.

- **Antigravity access tokens are bound to their account.** The cached access token is now tied to a hash of the refresh credential it was minted from, so switching accounts can never reuse the previous account's token. The hash is never logged.

- **Export and diagnostics hardening.** CSV export neutralises text cells that begin with `=`, `+`, `-`, `@`, a tab or a carriage return (the spreadsheet text marker is prefixed), so opening an export in a spreadsheet cannot execute a formula; numeric columns stay numeric. The diagnostics bundle and the last-good cache now write through the durable replace helper (unique temp file, fsync, rename), and the diagnostics sanitizer also redacts e-mail addresses.

- **Helper-CLI launch hardening.** The Qwen, Claude and Codex CLI launches accept only absolute paths on local fixed drives — no UNC, device, drive-relative or relative paths, and no removable or network drives — while the existing lookup order (PATH, standalone, npm, pnpm) is unchanged, so existing valid installs keep working. The Node launch drops environment variables that could inject modules or certificate authorities (`NODE_OPTIONS`, `NODE_PATH`, `NODE_EXTRA_CA_CERTS`), and the Qwen CLI's captured output is capped while reading instead of buffered without bound. MiniMax key-exchange errors now scrub the access token as well as the subscription key.

- **A separate dependency-audit workflow.** `.github/workflows/audit.yml` runs `cargo audit` and `npm audit --omit=dev` on every pull request and every push to `main`, with read-only permissions and every action pinned to a commit SHA. Accepted advisories live in files with a reason each (`src-tauri/.cargo/audit.toml`, `scripts/accepted-npm-advisories.json`, mirrored in `docs/accepted-advisories.md`). It is deliberately not part of the release gate. The main CI workflow's actions are pinned to SHAs as well, with read-only permissions.

- **Documentation cleanup.** `SECURITY.md` no longer hard-codes a version, `docs/trust.md` was brought up to date, and the agents' local working notes (hand-offs, QA hand-offs and similar files holding local user names, worktree paths or session links) were removed from the repository; facts they held that other documents rely on were moved into permanent docs first.

## Compatibility

Updating from v0.8.57 keeps every preference, history entry and cached reading; no settings, stored data or updater behaviour change. The one compatibility break is intentional and stated above: installers no longer migrate a pre-rename (0.4 or older) install in place — uninstall the old product first. The updater plugin remains at 2.13.0, so the update channel is unchanged.
