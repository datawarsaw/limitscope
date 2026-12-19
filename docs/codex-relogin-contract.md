# Codex Re-login: backend/UI contract

One user-initiated command renews the login of one configured Codex account.
It runs the official Codex CLI's browser login (`codex login`) for that
account's own `CODEX_HOME`. LimitScope never reads, writes or relays the
credential itself as part of this flow.

## Command

```ts
await invoke<void>("relogin_codex_account", { accountId });
```

- `accountId`: the stable provider id, `"openai-codex"` or
  `"openai-codex:secondary"`. Nothing else is accepted from the webview: no
  path, no arguments.
- Granted to the **main** window only. The floating bar must not call it.
- The promise stays pending while the user signs in in the browser, for up to
  **5 minutes**. Show the pending state and browser guidance for that time.
- Resolves with no value once the CLI reports success. The backend has then
  already requested a quota refresh; the new reading arrives through the
  usual snapshot event. The UI must not request another refresh.
- Success means the CLI finished, not that quota was read. The card leaves
  its expired state only when a snapshot says so.

## When to offer it

On a Codex account whose snapshot `errorCategory` is `auth_expired` or
`not_logged_in`. A paused account (`monitored: false`) is not refreshed
until monitoring resumes.

## Errors

Rejects with the shared `CommandError` shape, `{ code, message, transient }`.
`message` is fixed, display-safe text; CLI output, paths and login URLs are
never included. `transient` is always `false`: never retry automatically,
offer a manual retry. The UI selects its own fixed text by `code` and never
displays the received `message`.

| `code` | Meaning | Manual retry useful |
|---|---|---|
| `login_in_progress` | A Codex login is already running, for either account | after it ends |
| `login_timeout` | Not completed within 5 minutes; the CLI was stopped | yes |
| `login_failed` | The CLI could not start, or ended without success | yes |
| `codex_not_installed` | No official Codex CLI was found | after installing it |
| `codex_home_missing` | The account's Codex home is not an existing absolute folder | after fixing settings |
| `codex_home_collision` | The second account's home is the primary account's home | after fixing settings |
| `codex_account_unknown` | Unknown or unconfigured account id | no |
| `codex_accounts_unavailable` | Account settings could not be read safely | no |

Logins are serialized across accounts because the CLI's browser callback uses
one fixed local port. Disable Re-login on both accounts while one is pending.

## Folder changes during a login

- Starting a login takes the login slot before reading the configured accounts.
- While a login is running, `set_codex_accounts` rejects any change to either
  account's `codexHome` with a fixed, display-safe error message
  (`"Codex home folders cannot be changed while a Codex login is in progress."`)
  before anything is persisted or applied.
- Changing an account's `alias` or `monitored` flag remains allowed while a
  login is running.
- Account updates and login start share the same gate so there is no race:
  either the login sees the newly saved folders, or the folder change is
  rejected.

## App exit behavior

- On Windows, the CLI child process runs inside a non-inheritable Windows Job
  Object configured with `KILL_ON_JOB_CLOSE` and `SILENT_BREAKAWAY_OK`, owned
  by LimitScope.
- If LimitScope exits while a login is pending (tray quit, update restart, or
  crash), the OS closes the job handle and terminates the CLI process instead
  of leaving `codex.exe` orphaned.
- `SILENT_BREAKAWAY_OK` ensures any browser process launched by the CLI is not
  assigned to the job and stays open when the login ends or LimitScope exits.
- If the job cannot be created or assigned, the child is terminated and reaped
  and `relogin_codex_account` rejects with `login_failed`.
