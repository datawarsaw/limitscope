import { PredictionSummary } from "./PredictionBlocks";
import {
  primaryQuotaWindow,
} from "../../lib/quotaStrip";
import { formatResetLine } from "../../lib/format";
import {
  claudeLiveFor,
  claudeLiveNote,
  claudeWindowPair,
  formatReadingAge,
} from "../../lib/claudeLive";
import { formatResetCredits } from "../../lib/resetCredits";
import {
  providerSourceNote,
  providerStatusPresentation,
  visiblePrediction,
} from "../../lib/v03Integration";
import type { QuotaPrediction } from "../../lib/prediction/types";
import { toneFor } from "../../lib/dashboard";
import {
  mainQuotaPresentation,
  type QuotaPerspective,
} from "../../lib/quotaPresentation";
import type { ProviderUsage } from "../../types";
import type { CodexAccountSettings } from "../../lib/codexAccounts";
import { isCodexAuthExpired } from "../../lib/codexAccountRelogin";
import type { CodexAccountReloginController } from "../../hooks/useCodexAccountRelogin";
import { CodexReloginControl } from "../CodexReloginControl";
import { OpenDesignRefreshControl } from "../OpenDesignRefreshControl";
import { ClaudeRefreshControl } from "../ClaudeRefreshControl";
import { ClaudeStatuslineSetup } from "../ClaudeStatuslineSetup";
import { ClaudeNativeQuota } from "../ClaudeNativeQuota";

/**
 * Zone A — the visual anchor: the selected provider, its primary quota
 * window (deterministically the highest usable percent, exactly the quota
 * strip's concept), one large percentage, one strong meter, the reset
 * countdown, freshness, account/source attribution, and — only when the
 * prediction engine's visibility gate accepts it — the single pace line.
 * The big number stays neutral; tone lives on the meter, so high usage
 * never turns the whole panel red.
 */
export function PrimaryQuotaPanel({
  usage,
  now,
  predictionFor,
  perspective,
  codexAccounts = [],
  codexRelogin,
  refreshingQuota = false,
  onOpenSettings,
}: {
  usage: ProviderUsage;
  now: Date;
  predictionFor: (
    providerId: string,
    windowLabel: string,
  ) => QuotaPrediction | undefined;
  perspective: QuotaPerspective;
  codexAccounts?: readonly CodexAccountSettings[];
  codexRelogin?: CodexAccountReloginController;
  refreshingQuota?: boolean;
  onOpenSettings?: () => void;
}) {
  const status = providerStatusPresentation(usage, now);
  const primary = primaryQuotaWindow(usage);
  const presentation = mainQuotaPresentation(primary?.usedPercent, usage.id === "opendesign" ? "remaining" : perspective);
  const tone = primary === undefined ? "calm" : toneFor(primary.usedPercent);
  // Claude Code's live block: while the runtime reports one, the panel's
  // reading states its own age and its source note is the short live-check
  // note. A 5-hour window that has not started is not a reading, so it is
  // never the headline; when it is the only window, the panel says so.
  const live = claudeLiveFor(usage);
  const claudeNotStarted =
    primary === undefined ? claudeWindowPair(usage).notStarted : undefined;
  const primaryAge =
    live && primary?.observedAt ? formatReadingAge(primary.observedAt, now) : null;
  const primaryReset = primary?.resetText
    ? `At observation: ${primary.resetText}`
    : primary?.resetAt
      ? formatResetLine(primary.resetAt, now)
      : null;
  const resetLine = [primaryReset, primaryAge].filter(Boolean).join(" · ");
  const liveNote = live ? claudeLiveNote(usage, now) : null;
  const sourceNote = providerSourceNote(usage, now);
  const resetCredits = formatResetCredits(usage, now.getTime());
  const prediction =
    primary === undefined
      ? undefined
      : visiblePrediction(
          usage,
          primary.usedPercent,
          predictionFor(usage.id, primary.label.trim()),
        );

  return (
    <section className="primary-panel" aria-label={`${usage.name} primary quota`}>
      <header className="primary-head">
        <h2 className="primary-name">{usage.name}</h2>
        <span className="status-label" role="status">
          <span className={`status-dot status-${status.className}`} />
          <span>{status.label}</span>
        </span>
      </header>
      {usage.id === "opendesign" && usage.planType ? <p className="opendesign-plan">{`OpenDesign ${usage.planType}`}</p> : null}
      {usage.id === "opendesign" ? <OpenDesignRefreshControl /> : null}
      {usage.id === "claude-code" ? <ClaudeRefreshControl live={live !== null} /> : null}
      {usage.id === "claude-code" ? <ClaudeStatuslineSetup /> : null}
      {usage.id === "claude-code" ? <ClaudeNativeQuota now={now} live={live !== null} /> : null}

      {primary === undefined || presentation.displayPercent === null ? (
        // An errored provider's own source note already says "No saved
        // provider data"; only a quiet provider needs the empty line here.
        usage.error ? null : claudeNotStarted ? (
          <>
            <p className="primary-window">{claudeNotStarted.label.trim()}</p>
            <p className="primary-empty">Not started</p>
          </>
        ) : <p className="primary-empty">No quota windows</p>
      ) : (
        <>
          <p className="primary-window">{primary.label.trim()}</p>
          <div className="primary-metric-row">
            {/* Neutral by design: severity is carried by the meter (and the
                attention rail), so a high quota never floods the panel red. */}
            <span className="primary-percent">{presentation.label}</span>
            {presentation.isLimitReached ? (
              <span className="primary-limit-reached">Limit reached</span>
            ) : null}
          </div>
          <div
            className="bar primary-bar"
            role="progressbar"
            aria-label={`${primary.label.trim()} quota · ${presentation.label}`}
            aria-valuenow={presentation.meterAriaValueNow ?? undefined}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={presentation.meterAriaValueText}
          >
            <div
              className={`bar-fill tone-${tone}`}
              style={{
                width: `${Math.min(100, Math.max(0, presentation.meterPercent ?? 0))}%`,
              }}
            />
          </div>
          {resetLine ? <p className="primary-reset">{resetLine}</p> : null}
        </>
      )}

      {usage.error ? (
        <p className="provider-error" role="alert">
          {usage.error}
        </p>
      ) : null}
      {codexRelogin && isCodexAuthExpired(usage) ? (
        <CodexReloginControl
          usage={usage}
          accounts={codexAccounts}
          relogin={codexRelogin}
          refreshingQuota={refreshingQuota}
          onOpenSettings={onOpenSettings}
        />
      ) : null}
      {resetCredits ? (
        <div className="reset-credits" role="group" aria-label="Codex reset credits">
          <span>{resetCredits.bankLine}</span>
          <span>{resetCredits.applicabilityLine}</span>
        </div>
      ) : null}
      {/* The source note is the live-check note while a live block is
          reported (it can be empty: a healthy check with no stated schedule
          has nothing to say), and the provider's usual note otherwise. Plain
          text on purpose — the countdown in it changes with the clock and
          must not be announced each time it does. */}
      {sourceNote ? (
        <p
          className={
            "source-note primary-source" + (liveNote?.degraded ? " is-degraded" : "")
          }
        >
          {sourceNote}
        </p>
      ) : null}
      {usage.account?.note ? (
        <p className="account-note">{usage.account.note}</p>
      ) : null}
      {prediction ? (
        <PredictionSummary prediction={prediction} perspective={perspective} />
      ) : null}
    </section>
  );
}
