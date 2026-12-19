# LimitScope v0.8.46 — Release Notes

Follow-up to v0.8.45, based on independent reviews of Codex Re-login.

## Fixes

- The two Codex accounts can no longer share one folder by writing its path
  differently (`\\?\C:\...`, `\\localhost\C$\...`, a junction or a substituted
  drive). Before, a Re-login of the second account could then replace the
  primary account's login.
- A Codex home folder cannot be changed, and preferences cannot be reset,
  while a Codex login is running.
- Closing, updating or losing LimitScope during a login also ends the Codex
  CLI process. The browser stays open.
- The message shown after a login no longer disappears when one status read
  fails, or when a paused account is resumed.
- The Codex CLI is looked up on PATH first, so an old npm copy no longer takes
  precedence. Global pnpm installs are found as well.
- The Re-login button keeps keyboard focus during a login, and its status text
  stays available to screen readers.

## Compatibility

Settings, history, storage formats and updater trust are unchanged. If both
Codex accounts already point to the same folder, the second account now reports
it and needs its own folder.

## Known limitations

- A Codex home on an unreachable network drive can still slow LimitScope down.
- Automated tests use a mock CLI and do not exercise the real browser sign-in.
- A `codex.exe` launcher from Scoop, Volta or Bun may leave the CLI it started
  running after a timeout.
- The installer has no Authenticode signature, so Windows may warn when it is
  run by hand.
