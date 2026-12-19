# LimitScope v0.8.45 — Release Notes

Local Windows release candidate, built on released v0.8.44. Unsigned, not
installed and not published.

## Changes

- Adds **Re-login** for an OpenAI / Codex account whose session expired or is
  missing. It appears on that account's Status panel and in its Settings row,
  and names the account and Codex home it will renew.
- Re-login starts the official Codex CLI's browser sign-in (`codex login`) for
  that account's own Codex home. Quota refreshes once after it succeeds.
- Only one Codex login runs at a time, across both accounts. A login that is
  not completed within five minutes is stopped and can be retried.
- Failures show fixed text. CLI output, login URLs and received error text are
  never displayed.
- The connection guidance for an expired Codex account now points to Re-login.

## Security and compatibility

The window sends only an account id. The Codex home comes from the saved
account settings; a missing folder, or a second account sharing the primary
account's folder, is refused. The CLI's native executable is started directly,
without a shell or console window, and the CLI alone writes the credential.
The floating bar cannot start a login.

Settings, history, storage formats and updater trust are unchanged. Claude
quota, provider connections and the other v0.8.44 features are carried over
unchanged.

## Known limitations

- The real browser sign-in has not been exercised; tests use a mock CLI.
- Quitting LimitScope during a login can leave the CLI process running until
  that login ends.
- A Codex CLI that keeps credentials outside `auth.json` can report success
  while LimitScope still shows the account as expired.
- The local installer carries no updater signature or Authenticode signature,
  so Windows may warn before running it.
