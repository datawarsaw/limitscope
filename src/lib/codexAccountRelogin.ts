import { invoke } from "@tauri-apps/api/core";
import type { CodexAccountSettings } from "./codexAccounts";
import {
  CODEX_ACCOUNT_IDS,
  CODEX_PROVIDER_ID,
} from "./providerIds";
import { isRunningInTauri } from "./runtime";
import type { CommandError, ProviderUsage } from "../types";

/**
 * Frontend contract for user-initiated Codex account re-login.
 *
 * Aligns with `docs/codex-relogin-contract.md` and `src-tauri/src/codex_login.rs`:
 * - Invokes `relogin_codex_account` with `{ accountId }` only (main window only).
 * - Never sends a path or CLI arguments across IPC, never reads or writes
 *   credentials, and never calls `request_refresh` after sign-in (the backend
 *   requests one refresh on success; the card leaves its expired state only
 *   when a newer runtime snapshot reports a non-expired reading).
 * - Never retries automatically (`transient` is always `false`); failures
 *   surface display-safe copy and offer manual retry where appropriate.
 */

export const RELOGIN_CODEX_ACCOUNT_COMMAND = "relogin_codex_account";

export type CodexReloginErrorCode =
  | "login_in_progress"
  | "login_timeout"
  | "login_failed"
  | "codex_not_installed"
  | "codex_home_missing"
  | "codex_home_collision"
  | "codex_account_unknown"
  | "codex_accounts_unavailable"
  | "tauri_unavailable"
  | "unknown";

export type CodexReloginError = {
  code: CodexReloginErrorCode;
  /** Fixed, display-safe message; never contains raw CLI output, paths, or URLs. */
  message: string;
  /** Whether offering a manual Retry button is useful for this failure. */
  retryable: boolean;
  /** Whether checking/editing Codex account settings can resolve this failure. */
  needsSettings: boolean;
};

export type CodexReloginTarget = {
  accountId: string;
  displayName: string;
  codexHomeLabel: string;
  isExplicitHome: boolean;
  accountHint?: string;
  paused: boolean;
};

const RELOGIN_ELIGIBLE_ERROR_CATEGORIES = new Set([
  "auth_expired",
  "not_logged_in",
]);

const KNOWN_ERROR_METADATA: Readonly<
  Record<
    Exclude<CodexReloginErrorCode, "unknown">,
    { message: string; retryable: boolean; needsSettings: boolean }
  >
> = {
  login_in_progress: {
    message:
      "A Codex login is already in progress. Finish it in the browser first.",
    retryable: true,
    needsSettings: false,
  },
  login_timeout: {
    message:
      "The Codex login was not completed in time. Try again.",
    retryable: true,
    needsSettings: false,
  },
  login_failed: {
    message: "The Codex login did not complete. Try again.",
    retryable: true,
    needsSettings: false,
  },
  codex_not_installed: {
    message:
      "The Codex CLI was not found. Install it, then try again.",
    retryable: true,
    needsSettings: false,
  },
  codex_home_missing: {
    message:
      "This account's Codex home is not an existing folder. Check it in Settings.",
    retryable: true,
    needsSettings: true,
  },
  codex_home_collision: {
    message:
      "This account's Codex home is the same as the primary account's. Choose a different Codex home.",
    retryable: true,
    needsSettings: true,
  },
  codex_account_unknown: {
    message: "This Codex account is not configured.",
    retryable: false,
    needsSettings: true,
  },
  codex_accounts_unavailable: {
    message: "The Codex account settings could not be read.",
    retryable: false,
    needsSettings: false,
  },
  tauri_unavailable: {
    message:
      "Codex re-login is only available in the LimitScope desktop app.",
    retryable: false,
    needsSettings: false,
  },
};

function isKnownReloginErrorCode(
  code: unknown,
): code is Exclude<CodexReloginErrorCode, "unknown"> {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(KNOWN_ERROR_METADATA, code);
}

/**
 * True when a provider usage entry is a real configured Codex account whose
 * last refresh failed because the local session expired or is missing.
 */
export function isCodexAuthExpired(
  usage: ProviderUsage | undefined,
): boolean {
  if (!usage || usage.simulated) return false;
  if (!CODEX_ACCOUNT_IDS.includes(usage.id)) return false;
  return (
    typeof usage.errorCategory === "string" &&
    RELOGIN_ELIGIBLE_ERROR_CATEGORIES.has(usage.errorCategory)
  );
}

/**
 * Display metadata for the account targeted by Re-login, pairing the runtime
 * usage entry with the persisted Codex account settings so the user can verify
 * which ChatGPT account and CODEX_HOME folder they are renewing.
 */
export function codexReloginTarget(
  usage: ProviderUsage,
  accounts: readonly CodexAccountSettings[],
): CodexReloginTarget {
  const account = accounts.find((entry) => entry.accountId === usage.id);
  const fallbackName =
    usage.id === CODEX_PROVIDER_ID ? "Primary account" : "Second account";
  const displayName =
    usage.accountAlias?.trim() || account?.alias.trim() || fallbackName;
  const trimmedHome = account?.codexHome.trim() ?? "";
  const isExplicitHome = trimmedHome.length > 0;
  const codexHomeLabel = isExplicitHome
    ? trimmedHome
    : usage.id === CODEX_PROVIDER_ID
      ? "Default Codex home"
      : "Not configured";
  const accountHint = usage.account?.label?.trim() || undefined;
  const paused = usage.monitoringPaused === true || account?.monitored === false;

  return {
    accountId: usage.id,
    displayName,
    codexHomeLabel,
    isExplicitHome,
    ...(accountHint ? { accountHint } : {}),
    paused,
  };
}

/**
 * Maps any IPC rejection to fixed UI copy, selected by error code alone. The
 * rejection's own message is never shown, so no filter has to decide whether
 * arbitrary text is safe to display.
 */
export function normalizeCodexReloginError(error: unknown): CodexReloginError {
  if (error && typeof error === "object") {
    const record = error as CommandError;
    if (isKnownReloginErrorCode(record.code)) {
      const meta = KNOWN_ERROR_METADATA[record.code];
      return {
        code: record.code,
        message: meta.message,
        retryable: meta.retryable,
        needsSettings: meta.needsSettings,
      };
    }
  }
  return {
    code: "unknown",
    message: "The Codex login did not complete. Try again.",
    retryable: true,
    needsSettings: false,
  };
}

/**
 * Starts the official Codex CLI browser login for one known Codex account via
 * the main-window-only Tauri command. Passes `{ accountId }` and nothing else.
 */
export async function invokeCodexAccountRelogin(
  accountId: string,
): Promise<void> {
  if (!CODEX_ACCOUNT_IDS.includes(accountId)) {
    throw {
      code: "codex_account_unknown",
      message: KNOWN_ERROR_METADATA.codex_account_unknown.message,
      transient: false,
    } satisfies CommandError;
  }
  if (!isRunningInTauri()) {
    throw {
      code: "tauri_unavailable",
      message: KNOWN_ERROR_METADATA.tauri_unavailable.message,
      transient: false,
    } satisfies CommandError;
  }
  await invoke<void>(RELOGIN_CODEX_ACCOUNT_COMMAND, { accountId });
}
