import { PredictionDetail } from "./PredictionBlocks";
import { ZCodePlanGroups } from "./ZCodePlanGroups";
import { GrokBotPanel } from "./GrokBotPanel";
import { displayWindowLabel, toneFor, usableQuotaWindows } from "../../lib/dashboard";
import { primaryQuotaWindow } from "../../lib/quotaStrip";
import { formatResetLine } from "../../lib/format";
import {
  claudeAgePresentation,
  claudeLiveFor,
  claudeLiveNoteLines,
  formatReadingAge,
  isClaudeWindowNotStarted,
  type ClaudeAgePresentation,
} from "../../lib/claudeLive";
import { visiblePrediction } from "../../lib/v03Integration";
import type { QuotaPrediction } from "../../lib/prediction/types";
import type { LimitWindow, ProviderUsage } from "../../types";
import {
  mainQuotaPresentation,
  type QuotaPerspective,
} from "../../lib/quotaPresentation";

/**
 * Zone B — explanation, not repetition: every valid quota window of the
 * selected provider as a compact row (label, percent, meter, reset), plus
 * the per-window projection detail behind the same visibility gate the card
 * era used. Malformed windows (empty label, non-finite or out-of-range
 * percent) are excluded here exactly as the quota strip excludes them, so a
 * broken payload can neither render nor feed the primary panel.
 *
 * For a Claude Code live panel this list also carries the check note at its
 * bottom, after both windows' information: the state line and either the
 * next-check line (per-row ages) or the single combined age line (windows
 * observed within a minute of each other) — the same rule the detail card
 * follows (claudeAgePresentation).
 */
export function QuotaWindowList({
  usage,
  now,
  predictionFor,
  perspective,
}: {
  usage: ProviderUsage;
  now: Date;
  predictionFor: (
    providerId: string,
    windowLabel: string,
  ) => QuotaPrediction | undefined;
  perspective: QuotaPerspective;
}) {
  const windows = usableQuotaWindows(usage);
  const live = claudeLiveFor(usage);
  const isClaudeLive = usage.id === "claude-code" && live !== null;
  const shownLabel = primaryQuotaWindow(usage)?.label ?? null;
  const agePres = claudeAgePresentation(live, usage.limits, shownLabel, now);
  return (
    <section className="window-panel" aria-label={`${usage.name} quota windows`}>
      <h3 className="panel-heading">Quota windows</h3>
      {windows.length === 0 ? (
        <p className="window-empty">No quota windows available</p>
      ) : (
        <div>
          {windows.map((limit) => (
            <WindowRow
              key={limit.label}
              usage={usage}
              limit={limit}
              now={now}
              predictionFor={predictionFor}
              perspective={perspective}
              ageMode={agePres.mode}
            />
          ))}
        </div>
      )}
      {isClaudeLive && live ? (
        <ClaudeWindowNotes usage={usage} live={live} agePres={agePres} now={now} />
      ) : null}
      <ZCodePlanGroups usage={usage} now={now} />
      <GrokBotPanel usage={usage} now={now} perspective={perspective} />
    </section>
  );
}

/**
 * The check note at the bottom of the Claude Code window list, after both
 * windows' information. In "rows" mode it is the state line plus the
 * next-check line while each row carries its own age; in "single" mode the
 * next-check line is replaced by the one combined age line, so the schedule
 * is never stated twice. Plain text, never a live region: the countdown
 * changes with the clock and must not be announced each time it does.
 */
function ClaudeWindowNotes({
  usage,
  live,
  agePres,
  now,
}: {
  usage: ProviderUsage;
  live: NonNullable<ReturnType<typeof claudeLiveFor>>;
  agePres: ClaudeAgePresentation;
  now: Date;
}) {
  const hasReading = usableQuotaWindows(usage).some(
    (limit) => !isClaudeWindowNotStarted(limit),
  );
  const note = claudeLiveNoteLines(live, hasReading, now);
  const secondLine =
    agePres.mode === "single" && agePres.line ? agePres.line : note.nextCheck;
  const className = "source-note" + (note.degraded ? " is-degraded" : "");
  return (
    <>
      {note.state ? <p className={className}>{note.state}</p> : null}
      {secondLine ? <p className="source-note">{secondLine}</p> : null}
    </>
  );
}

/**
 * One window row. A Claude Code window that has not started says so instead
 * of showing a percentage. Ages follow the shared rule: in "rows" mode each
 * dated window states its own age on the label line (so the value line never
 * wraps), in "single" mode no row states an age — the list's bottom line
 * carries it. The age is plain text, not a live region: it changes with the
 * clock and must not be announced each time it does. Window names use the
 * shared wording, so the dashboard and the floating bar agree.
 */
function WindowRow({
  usage,
  limit,
  now,
  predictionFor,
  perspective,
  ageMode,
}: {
  usage: ProviderUsage;
  limit: LimitWindow;
  now: Date;
  predictionFor: (
    providerId: string,
    windowLabel: string,
  ) => QuotaPrediction | undefined;
  perspective: QuotaPerspective;
  ageMode: ClaudeAgePresentation["mode"];
}) {
  const presentation = mainQuotaPresentation(limit.usedPercent, usage.id === "opendesign" ? "remaining" : perspective);
  const tone = toneFor(limit.usedPercent);
  const notStarted = isClaudeWindowNotStarted(limit);
  const live = claudeLiveFor(usage);
  const age =
    live && ageMode === "rows" && limit.observedAt
      ? formatReadingAge(limit.observedAt, now)
      : null;
  const label = displayWindowLabel(usage, limit.label);
  const reset = limit.resetText
    ? `At observation: ${limit.resetText}`
    : limit.resetAt
      ? formatResetLine(limit.resetAt, now)
      : null;
  const prediction = notStarted
    ? undefined
    : visiblePrediction(
        usage,
        limit.usedPercent,
        predictionFor(usage.id, limit.label),
      );
  return (
    <div className="limit">
      <div className="limit-row">
        <span className="limit-label">{label}</span>
        <span className="limit-figures">
          {notStarted ? (
            <span className="limit-not-started">Not started</span>
          ) : (
            <span className={`limit-percent tone-${tone}`}>{presentation.label}</span>
          )}
          {age ? <span className="limit-age">{age}</span> : null}
        </span>
      </div>
      {notStarted ? null : (
        <div
          className="bar"
          role="progressbar"
          aria-label={`${label} quota · ${presentation.label}`}
          aria-valuenow={presentation.meterAriaValueNow ?? undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={presentation.meterAriaValueText}
        >
          <div
            className={`bar-fill tone-${tone}`}
            style={{ width: `${Math.min(100, Math.max(0, presentation.meterPercent ?? 0))}%` }}
          />
        </div>
      )}
      {reset ? <span className="limit-reset">{reset}</span> : null}
      {!notStarted && presentation.isLimitReached ? (
        <span className="limit-reached">Limit reached</span>
      ) : prediction ? (
        <PredictionDetail prediction={prediction} perspective={perspective} now={now} />
      ) : null}
    </div>
  );
}
