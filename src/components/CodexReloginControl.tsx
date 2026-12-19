import type { CodexAccountSettings } from "../lib/codexAccounts";
import {
  codexReloginTarget,
  isCodexAuthExpired,
} from "../lib/codexAccountRelogin";
import type { CodexAccountReloginController } from "../hooks/useCodexAccountRelogin";
import type { ProviderUsage } from "../types";

export type CodexReloginControlProps = {
  usage: ProviderUsage;
  accounts: readonly CodexAccountSettings[];
  relogin: CodexAccountReloginController;
  /** True while the shared runtime has a refresh cycle in flight. */
  refreshingQuota?: boolean;
  /** Optional shortcut to Settings (e.g. from Status when CODEX_HOME needs attention). */
  onOpenSettings?: () => void;
  /** Tighter spacing when embedded inside a Settings account row. */
  compact?: boolean;
};

/**
 * Main-window-only re-login control for an expired Codex account.
 *
 * Shows the exact target account and its CODEX_HOME folder, runs the
 * official Codex CLI browser login via the shared main-window controller,
 * serializes across accounts, guides the user through the browser flow,
 * reports safe manual-retry errors, and reflects the backend-triggered
 * quota refresh until a newer runtime snapshot clears the expired state.
 */
export function CodexReloginControl({
  usage,
  accounts,
  relogin,
  refreshingQuota = false,
  onOpenSettings,
  compact = false,
}: CodexReloginControlProps) {
  if (!isCodexAuthExpired(usage)) return null;

  const target = codexReloginTarget(usage, accounts);
  const entry = relogin.entryFor(usage.id);
  const isPending =
    entry.phase === "pending" || relogin.activeAccountId === usage.id;
  const isOtherPending =
    relogin.activeAccountId !== null && relogin.activeAccountId !== usage.id;
  const isRefreshing = entry.phase === "refreshing";
  const isRefreshBusy = isRefreshing && refreshingQuota;
  const isRetryState =
    entry.phase === "refresh-still-expired" ||
    (entry.phase === "error" && entry.error?.retryable !== false) ||
    (isRefreshing && !refreshingQuota);

  const buttonLabel = isPending
    ? "Waiting for browser sign-in…"
    : isRefreshBusy
      ? "Refreshing quota…"
      : isRetryState
        ? "Retry re-login"
        : "Re-login";

  const buttonAriaLabel = isPending
    ? `Waiting for browser sign-in for ${target.displayName}`
    : isRefreshBusy
      ? `Refreshing quota for ${target.displayName}`
      : isRetryState
        ? `Retry re-login for ${target.displayName}`
        : `Re-login ${target.displayName}`;

  const disabled = isPending || isOtherPending || isRefreshBusy;
  const showSettingsShortcut =
    Boolean(onOpenSettings) &&
    (entry.error?.needsSettings === true || target.paused);

  let guidance: string | null = null;
  if (isPending) {
    const homePhrase = target.isExplicitHome
      ? target.codexHomeLabel
      : "your default Codex home";
    guidance = `Finish signing in to ${target.displayName} in your browser (up to 5 min). Use the ChatGPT account for ${homePhrase}; LimitScope will refresh quota automatically when sign-in completes.`;
  } else if (isOtherPending) {
    guidance = `A Codex login for ${relogin.activeTargetName ?? "another account"} is in progress in your browser. Finish it first before starting another.`;
  } else if (isRefreshing) {
    guidance = `Sign-in finished for ${target.displayName}. Refreshing quota automatically — this card updates when the new reading arrives.`;
  } else if (entry.phase === "completed-paused") {
    guidance = `Sign-in finished for ${target.displayName}. Monitoring is paused, so quota will refresh once you resume monitoring in Settings.`;
  } else if (entry.phase === "idle") {
    guidance = target.paused
      ? `Opens the official Codex CLI browser sign-in for ${target.displayName}. Monitoring is paused; resume it in Settings after sign-in to refresh quota.`
      : `Opens the official Codex CLI browser sign-in for ${target.displayName} and refreshes quota automatically after sign-in.`;
  }

  const alertMessage =
    entry.phase === "error" && entry.error
      ? entry.error.message
      : entry.phase === "refresh-still-expired"
        ? `Sign-in finished, but the quota refresh for ${target.displayName} still reports an expired session. Make sure you signed into the right ChatGPT account in the browser, then retry.`
        : null;

  return (
    <div
      className={compact ? "codex-relogin codex-relogin-compact" : "codex-relogin"}
      role="group"
      aria-label={`Re-login for ${target.displayName}`}
      data-relogin-account={target.accountId}
      data-relogin-phase={entry.phase}
    >
      <div className="codex-relogin-head">
        <div className="codex-relogin-target">
          <span className="codex-relogin-target-label">Target:</span>{" "}
          <strong className="codex-relogin-target-name">
            {target.displayName}
          </strong>
          <span className="codex-relogin-sep" aria-hidden="true">
            ·
          </span>
          <span className="codex-relogin-home">
            {target.isExplicitHome
              ? `CODEX_HOME: ${target.codexHomeLabel}`
              : target.codexHomeLabel}
          </span>
          {target.accountHint ? (
            <>
              <span className="codex-relogin-sep" aria-hidden="true">
                ·
              </span>
              <span className="codex-relogin-hint">{target.accountHint}</span>
            </>
          ) : null}
        </div>
        <div className="codex-relogin-actions">
          <button
            type="button"
            className="codex-relogin-btn"
            aria-label={buttonAriaLabel}
            aria-busy={isPending || isRefreshBusy || undefined}
            aria-disabled={disabled || undefined}
            onClick={() => {
              // Guard instead of the native disabled attribute so a focused
              // button keeps keyboard focus while the login is in flight.
              if (disabled) return;
              void relogin.startRelogin(target.accountId);
            }}
          >
            {buttonLabel}
          </button>
          {showSettingsShortcut ? (
            <button
              type="button"
              className="codex-relogin-secondary-btn"
              onClick={onOpenSettings}
            >
              Open Settings
            </button>
          ) : null}
        </div>
      </div>

      {/* Always mounted so guidance changes are announced by screen readers. */}
      <p className="codex-relogin-guidance" role="status">
        {guidance}
      </p>

      {alertMessage ? (
        <p className="codex-relogin-error" role="alert">
          {alertMessage}
        </p>
      ) : null}
    </div>
  );
}
