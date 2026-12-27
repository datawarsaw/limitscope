# Accepted advisories

Every dependency advisory that remains in this repository's lockfiles after
the v0.8.58 dependency update, with the reason it is accepted. Anything not
listed here fails the audit: `cargo audit` applies the Rust list from
[`src-tauri/.cargo/audit.toml`](../src-tauri/.cargo/audit.toml) (same IDs,
reasons in the comments), and the npm gate
([`scripts/audit-npm-gate.mjs`](../scripts/audit-npm-gate.mjs)) compares
`npm audit --omit=dev` findings against
[`scripts/accepted-npm-advisories.json`](../scripts/accepted-npm-advisories.json).
Both run in the separate [`audit.yml`](../.github/workflows/audit.yml)
workflow on every pull request and every push to `main` — deliberately not
part of the release gate. Re-check this file on every dependency update: an
entry may only be removed when the advisory no longer fires.

## Rust (cargo audit)

Before v0.8.58: 19 vulnerabilities. After the update: 7, all accepted below.
The update brought rustls 0.23.49, rustls-webpki 0.103.17, serde_json
1.0.157, url 2.5.9, cookie 0.18.4, tokio 1.55, webpki-root-certs 1.0.12,
rustix 1.1.7, tao 0.38 and rusqlite 0.41.1 (libsqlite3-sys 0.39.1, bundling
SQLite 3.54) within the existing semver ranges.

| Advisory | Crate | Reason accepted |
| --- | --- | --- |
| RUSTSEC-2026-0724 | zbus 5.19.0 | Linux-only chain: pulled in by tauri-plugin-notification and tauri-plugin-single-instance for D-Bus on Linux. Not compiled into the Windows target this project ships; no Windows code path reaches it. The fix (zbus 6.9) is a major bump outside the plugins' semver ranges. |
| RUSTSEC-2026-0367 | zip 4.6.1 | From tauri-plugin-updater, pinned at `=2.13.0` (see below). SUID/SGID preservation is Unix-only metadata, and the extraction path is unreachable with this feed (see the zip note). |
| RUSTSEC-2026-0368 | zip 4.6.1 | Same zip note: symlink-target extraction is reachable only through ZIP-archive updates, which the Windows NSIS-exe feed never produces, behind minisign signature verification. |
| RUSTSEC-2026-0369 | zip 4.6.1 | Same zip note: Unix-permission application through symlinks, same reachability argument. |
| RUSTSEC-2026-0429 | zip 4.6.1 | Same zip note: declared-size abort, same reachability argument. |
| RUSTSEC-2026-0545 | zip 4.6.1 | Same zip note: AES-entry authentication checking, same reachability argument. |
| RUSTSEC-2026-0548 | zip 4.6.1 | Same zip note: local-header name confusion, same reachability argument. |
| RUSTSEC-2026-0543 | chrono 0.4.46 | Unmaintained-warning with no fixed upgrade available; chrono is a direct dependency in active use. Re-evaluate when a maintained successor with a migration path exists. |
| RUSTSEC-2026-0371 | zbus_names 4.3.5 | Part of the Linux-only zbus 5 chain (see RUSTSEC-2026-0724); unmaintained-warning, no fixed upgrade inside the plugins' semver ranges. |
| RUSTSEC-2026-0370 | zvariant 5.15.1 | Same zbus 5 chain argument. |
| RUSTSEC-2026-0372 | zvariant_derive 5.15.1 | Same zbus 5 chain argument. |

### The zip note (why the updater stays at 2.13.0)

tauri-plugin-updater 2.13.0 depends on `zip = "4"` on Windows; 2.14.x moved
to zip 9, which fixes all six zip advisories. Adopting 2.14.x is gated on
proving a complete signed update cycle, and that proof is only allowed with
a **throwaway key pair and a separate product name and identifier** — the
owner's signing key and its password are never read or used, and **any
install counts as "don't install the app"**. That proof has not been made,
so the plugin stays at 2.13.0 and the zip advisories are accepted.

The acceptance rests on verified reachability, not on hope: in the plugin
source (`tauri-plugin-updater-2.13.0/src/updater.rs`, `fn extract`), the zip
extraction path (`extract_zip` → `ZipArchive::extract`) runs **only** when
the downloaded update bytes are a ZIP archive (`infer::archive::is_zip`).
The Windows feed ships an NSIS setup **exe**, which takes the `extract_exe`
path (written to a temp file and executed as the installer). Additionally,
the update signature is verified against the minisign public key embedded in
the app **before** any extraction, so feeding a malicious archive requires
the signing key. The SUID/SGID and Unix-permission advisories concern Unix
metadata that Windows never applies.

## npm (npm audit --omit=dev)

The production dependency tree currently has **no** known advisories, so
[`scripts/accepted-npm-advisories.json`](../scripts/accepted-npm-advisories.json)
holds an empty accepted list: any future finding fails the gate until it is
either fixed or added there with a reason. Dev-only dependencies are out of
scope by construction (`--omit=dev`): they never ship in the app.
