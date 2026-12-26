import { useEffect, useRef } from "react";
import type { CSSProperties, FocusEvent } from "react";
import type { ClaudeLiveUsage } from "../types";
import { claudeLiveNoteLines, formatReadingAge } from "../lib/claudeLive";
import { formatCountdown } from "../lib/format";
import { claudeTimesNote } from "../lib/v03Integration";
import type { FloatingQuotaItem } from "../lib/floatingQuota";
import {
  DETAIL_CARD_WIDTH,
  FLOATING_QUOTA_PERSPECTIVE,
  cardReadingObservedAt,
  detailCardWidth,
  floatingDetailRowLabel,
} from "../lib/floatingQuota";
import { isCodexProviderId } from "../lib/providerIds";
import { formatCreditExpiry, formatResetCredits } from "../lib/resetCredits";
import {
  floatingQuotaPresentation,
  quotaColorLevel,
  resetCountdownLabel,
} from "../lib/quotaPresentation";
import type { UseFirstResult } from "../lib/useFirst";
import { ProviderMark, UseFirstFlame } from "./FloatingProviderItem";
import { GrokBotSection } from "./GrokBotSection";
import { MistralBudgetSection } from "./MistralBudgetSection";
import { OpenDesignRefreshControl } from "./OpenDesignRefreshControl";

/**
 * The primary reset line follows the approved card: window label, "reset
 * in", countdown. Missing reset data stays visibly unavailable — never
 * invented.
 */
function primaryResetLine(
  item: FloatingQuotaItem,
  now: Date,
): { muted: string; strong: string | null } {
  if (item.resetText) return { muted: `${item.windowLabel} · At observation: ${item.resetText}`, strong: null };
  const primary = item.primaryReset;
  if (primary) {
    const countdown = formatCountdown(primary.resetAt, now);
    if (countdown) {
      return { muted: resetCountdownLabel(primary.label) + " reset in ", strong: countdown };
    }
    return { muted: primary.label + " · Reset time passed", strong: null };
  }
  if (!item.resetAt) return { muted: "No reset time", strong: null };
  const countdown = formatCountdown(item.resetAt, now);
  return countdown
    ? { muted: "Resets in ", strong: countdown }
    : { muted: "Reset time passed", strong: null };
}

/**
 * One window inventory row: label, remaining value with countdown, and a
 * thin semantic meter. Values stay neutral text; the meter carries the
 * quota color, matching the approved card. Since v0.8.57 the card states no
 * per-row ages — one bottom line carries the reading age for the whole card.
 * A window that has not started says so instead of showing a percentage.
 */
function WindowRow({
  item,
  label,
  usedPercent,
  resetAt,
  resetText,
  notStarted = false,
  now,
}: {
  item: FloatingQuotaItem;
  label: string;
  usedPercent: number;
  resetAt: string | null;
  resetText?: string;
  notStarted?: boolean;
  now: Date;
}) {
  const presentation = floatingQuotaPresentation(
    usedPercent,
    FLOATING_QUOTA_PERSPECTIVE,
  );
  const countdown = resetAt ? formatCountdown(resetAt, now) : null;
  return (
    <div className="fq-window-row" key={label}>
      <div className="fq-window-head">
        <span className="fq-window-label">{label}</span>
      </div>
      <div className="fq-window-body">
        <p className="fq-window-line">
          {notStarted ? (
            <span className="fq-window-value">Not started</span>
          ) : (
            <>
              <span className="fq-window-value">
                {presentation.displayPercentText}
              </span>
              {presentation.displayPercent !== null ? (
                <span> remaining</span>
              ) : null}
              {/* Each trailing fact is its own inline block, separated by a
                  real space, so a long row wraps between facts and never
                  inside one — and never overflows the card. */}
              {countdown ? (
                <>
                  {" "}
                  <span className="fq-window-count">
                    · resets in <span className="fq-window-strong">{countdown}</span>
                  </span>
                </>
              ) : null}
              {resetText ? <span className="fq-observed-reset">{` · At observation: ${resetText}`}</span> : null}
            </>
          )}
        </p>
        {notStarted ? null : (
          <span
            className="fq-meter fq-meter-row"
            data-quota={quotaColorLevel(presentation)}
            role="progressbar"
            aria-label={`${item.name} ${label} quota · ${presentation.ariaLabel}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={presentation.meterAriaValueNow ?? undefined}
            aria-valuetext={presentation.meterAriaValueText}
          >
            <span
              className="fq-meter-fill"
              style={{ width: `${presentation.meterPercent ?? 0}%` }}
            />
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * What the Claude Code live check is doing: at most one quiet line under
 * the quota windows. A healthy check states nothing; a check that cannot run
 * says so, and that the reading shown is the last one, in the amber a
 * retained reading wears elsewhere on the card. Since v0.8.57 the schedule
 * line ("Next check in…") is gone from this card — the runtime still
 * publishes nextCheckAt for the dashboard, but the card's own bottom line
 * carries the reading age instead. Plain text, never a live region.
 */
function ClaudeLiveNote({
  live,
  hasReading,
  now,
}: {
  live: ClaudeLiveUsage;
  hasReading: boolean;
  now: Date;
}) {
  const note = claudeLiveNoteLines(live, hasReading, now);
  if (!note.state) return null;
  const className = "fq-popover-note" + (note.degraded ? " is-degraded" : "");
  return <p className={className}>{note.state}</p>;
}

/**
 * The one provider detail card. Hover previews and pinned clicks render
 * exactly this component — same layout, data, meters, reset line, and
 * account footer; only the pin (a held-open click) may move focus into it.
 */
export function FloatingProviderPopover({
  item,
  pinned,
  now,
  note,
  align,
  exiting,
  useFirst = null,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
}: {
  item: FloatingQuotaItem;
  pinned: boolean;
  now: Date;
  note: string | null;
  align: number;
  exiting: boolean;
  /** The use-first result when this card's account is the winner. */
  useFirst?: UseFirstResult | null;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocus: (event: FocusEvent<HTMLDivElement>) => void;
  onBlur: (event: FocusEvent<HTMLDivElement>) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pinned) return;
    // preventScroll: the window is sized to the card, but until that resize
    // lands a focus-driven scroll would push the pill out of the viewport —
    // the bar must stay visible no matter how tall the card is.
    ref.current?.focus({ preventScroll: true });
  }, [pinned, item.providerId]);

  const presentation = floatingQuotaPresentation(
    item.usedPercent ?? item.percent,
    FLOATING_QUOTA_PERSPECTIVE,
  );
  const reset = primaryResetLine(item, now);
  // The card's one reading age (v0.8.57): the older of Claude's shown window
  // times, else the entry's own observation stamp. No valid time, no line.
  const observedAt = cardReadingObservedAt(item);
  const readingAge = observedAt ? formatReadingAge(observedAt, now) : null;
  const resetCredits = formatResetCredits(
    { id: item.providerId, resetCredits: item.resetCredits },
    now.getTime(),
  );
  // Antigravity's card is wider than the shared 300px so its four family
  // rows each read on one line; every other card keeps the shared width.
  // The class drives the CSS width (min(344px, 100%)) and the one-line rows;
  // the alignment clamp in FloatingQuotaBar uses the same detailCardWidth.
  const isWide = detailCardWidth(item.providerId) > DETAIL_CARD_WIDTH;
  // The use-first note's second sentence. The wide card leaves 314px of
  // content width for the note line, and the full sentence overflows it
  // next to a family name ("Use first with Gemini models. …"), so family
  // cards shorten it to keep the note on ONE line. Cards without a family
  // keep the full text.
  //
  // "Resets soonest…" tail only when resetsSoonest and usable >= 15.
  // "Finish the last N%…" tail only when usable < 15 and there is a reset
  // time. Otherwise no tail.
  const useFirstTail = useFirst
    ? useFirst.resetsSoonest && useFirst.usableWeekly >= 15
      ? useFirst.familyName
        ? " Resets soonest."
        : " Resets soonest with plenty left."
      : useFirst.usableWeekly < 15 && useFirst.weeklyResetAt !== null
        ? ` Finish the last ${Math.max(1, Math.round(useFirst.usableWeekly))}%${useFirst.familyName ? "." : " before it resets."}`
        : null
    : null;

  return (
    <div
      ref={ref}
      className={
        "fq-popover" +
        (isWide ? " is-wide" : "") +
        (exiting ? " is-exiting" : "")
      }
      data-tauri-drag-region="false"
      data-provider={item.providerId}
      role="dialog"
      aria-label={item.name}
      tabIndex={-1}
      style={{ "--fq-align": `${align}px` } as CSSProperties}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {/* Re-keyed per provider: switching segments remounts this body so the
          swap crossfades while the card itself glides to its new anchor. It
          also owns the semantic quota color: a remounted card starts at the
          new provider's band, while a quota update inside one provider keeps
          the same card and eases between bands. */}
      <div
        className="fq-card"
        key={item.providerId}
        data-quota={quotaColorLevel(presentation)}
      >
        <header className="fq-popover-head">
          {/* The muted mark ties the card back to its collapsed segment; like
             on the bar, it carries identity only, never quota state. */}
          <span className="fq-popover-mark" aria-hidden="true">
            <ProviderMark id={item.providerId} />
          </span>
          <strong>{item.name}</strong>
          {/* The account is named here, on the expanded card, and never on
             the collapsed bar: the compact bar stays a clean quota readout
             with no account badge beside its percentages. */}
          {item.accountAlias ? (
            <span className="fq-account-alias">{item.accountAlias}</span>
          ) : null}
          {/* The healthy chip is clutter for every provider, Claude included:
              only a degraded reading earns a label. A healthy Claude card
              therefore shows no "Recent" chip, exactly like a healthy card
              of any other provider; a degraded one still names its state
              ("Last known", "Unknown", "Unavailable"). */}
          {item.statusClass !== "ok" ? (
            <span className={"fq-status status-" + item.statusClass}>
              {item.statusLabel}
            </span>
          ) : null}
        </header>

        <p className="fq-value">
          <span className="fq-value-num">{presentation.displayPercentText}</span>
          {presentation.displayPercent !== null ? (
            <span className="fq-value-unit">remaining</span>
          ) : null}
        </p>
        <p className="fq-primary-reset">
          {reset.strong ? (
            <>
              {reset.muted}
              <strong>{reset.strong}</strong>
            </>
          ) : (
            reset.muted
          )}
        </p>
        {presentation.displayPercent !== null ? (
          <span
            className="fq-meter fq-meter-primary"
            role="progressbar"
            aria-label={`${item.name} quota · ${presentation.ariaLabel}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={presentation.meterAriaValueNow ?? undefined}
            aria-valuetext={presentation.meterAriaValueText}
          >
            <span
              className="fq-meter-fill"
              style={{ width: `${presentation.meterPercent ?? 0}%` }}
            />
          </span>
        ) : null}

        {/* The Mistral rows carry their own money, reset and availability,
            so the generic window list would repeat the same two pools in a
            second, thinner shape. It stays for every other provider. */}
        {item.windows.length > 0 && !item.mistralBudgets ? (
          <div className="fq-windows">
            {item.windows.map((window) => (
              <WindowRow
                key={window.label}
                item={item}
                label={floatingDetailRowLabel(item.providerId, window.label)}
                usedPercent={window.usedPercent}
                resetAt={window.resetAt}
                resetText={window.resetText}
                notStarted={window.notStarted === true}
                now={now}
              />
            ))}
          </div>
        ) : null}

        {item.mistralBudgets ? (
          <MistralBudgetSection budgets={item.mistralBudgets} />
        ) : null}

        {isCodexProviderId(item.providerId) ? (
          <section className="fq-credit-bank" aria-label="Codex reset credits">
            <strong>Reset Bank</strong>
            {resetCredits ? (
              <>
                <p>{resetCredits.bankLine}</p>
                <p>{resetCredits.applicabilityLine}</p>
                <p>{formatCreditExpiry(item.resetCredits, now.getTime())}</p>
              </>
            ) : <p>Reset credits unavailable</p>}
          </section>
        ) : null}

        {/* Grok Bot lives below a hairline, separate from the Grok Weekly
            quota above: a different pool, a different meter. The runtime's
            passive observation is what the main dashboard shows for the
            same pool, so both windows agree; the explicit Refresh is the
            manual fallback read. */}
        {item.providerId === "grok" ? (
          <GrokBotSection now={now} observation={item.grokBot} />
        ) : null}
        {item.providerId === "opendesign" ? <OpenDesignRefreshControl /> : null}

        {item.error ? (
          <p className="fq-popover-error" role="alert">
            {item.error}
          </p>
        ) : null}
        {/* Claude Code's source note. A live block replaces the long
            statusLine explanation with the short live-check lines (next
            check, checking, backoff). The lines are plain text, never a
            live region: the countdown in them changes with the clock and
            must not be announced each time it does. Without a live block —
            an older runtime — the statusLine explanation stays. */}
        {item.claudeLive ? (
          <ClaudeLiveNote live={item.claudeLive} hasReading={item.windows.some((window) => !window.notStarted)} now={now} />
        ) : item.providerId === "claude-code" && !note ? (
          <p className="fq-popover-note">{claudeTimesNote(item.claudeStatuslineTimes, now)}</p>
        ) : null}
        {item.claudeLive ? null : note ? <p className="fq-popover-note">{note}</p> : null}

        {item.accountLabel ? (
          <footer className="fq-footer">
            <span className="fq-footer-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path
                  fill="currentColor"
                  d="M12 12a4.4 4.4 0 1 0-4.4-4.4A4.4 4.4 0 0 0 12 12Zm0 2.1c-3.9 0-7.4 2-7.4 4.6v.9h14.8v-.9c0-2.6-3.5-4.6-7.4-4.6Z"
                />
              </svg>
            </span>
            <p className="fq-popover-account">account: {item.accountLabel}</p>
          </footer>
        ) : null}

        {/* The "use first" note: one line as the last note on the winner's
            card only. Flame inline with ONE text block that wraps normally.
            Names the pool for Antigravity's two families, whose second
            sentence is shortened (useFirstTail) so the note stays on one
            line at the wide card. */}
        {useFirst ? (
          <p className="fq-popover-note fq-use-first-note">
            <UseFirstFlame />
            <span className="fq-use-first-text">
              {useFirst.familyName
                ? `Use first with ${useFirst.familyName} models.`
                : "Use first."}
              {useFirstTail ? (
                <span className="fq-use-first-dim">{useFirstTail}</span>
              ) : null}
            </span>
          </p>
        ) : null}

        {/* The reading age: the LAST line of every card (v0.8.57, approved
            mockup version A). It states when the shown values were really
            observed — a retained entry keeps its original time — and replaces
            the old "Checked <time>" note and Claude's next-check lines on
            this card. Amber while the card's status is stale / last known.
            Plain text, not a live region: it re-renders with the clock tick
            (useNow) and must not be announced on every change. No valid
            time, no line — never an invented one. */}
        {readingAge ? (
          <p
            className={
              "fq-popover-note" + (item.statusClass === "stale" ? " is-degraded" : "")
            }
          >
            Updated {readingAge}
          </p>
        ) : null}

      </div>
    </div>
  );
}
