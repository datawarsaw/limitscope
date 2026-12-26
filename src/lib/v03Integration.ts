import type { QuotaObservation } from "./quotaHistory";
import type { QuotaPrediction } from "./prediction/types";
import { formatAge, formatTime } from "./format";
import {
  claudeLiveFreshness,
  claudeLiveNote,
  claudeLiveNoteText,
  type ClaudeLiveFreshness,
} from "./claudeLive";
import { baseProviderId, CLAUDE_CODE_PROVIDER_ID } from "./providerIds";
import type { ProviderUsage } from "../types";

export type ProviderStatusPresentation = {
  label:
    | "Recent"
    | "Last known"
    | "Live"
    | "Cached"
    | "Stale"
    | "Refresh failed"
    | "Cooldown"
    | "Unavailable"
    | "Mock"
    | "Unknown"
    /** Collection is paused: the reading is frozen, not current. */
    | "Monitoring off";
  className: "ok" | "stale" | "error" | "unknown" | "mock" | "paused";
};

const CLAUDE_WINDOW_FRESH_MS = 15 * 60 * 1000;

/**
 * How a live-checked Claude Code reading is labelled by the age of the
 * window that is shown: "Live" while it was observed within the last eight
 * minutes (the lane's true cadence is about six), "Recent" after that, and
 * "Last known" only once the reading is past fifteen minutes AND something
 * is wrong — the lane is backing off or unavailable, the next check is
 * missing or overdue (never mid-check), or the reading is over forty
 * minutes old. A healthy idle lane between its 15-30 minute checks stays
 * "Recent". Both fresh states keep the healthy class, exactly like the
 * statusLine rule below.
 */
const CLAUDE_LIVE_FRESHNESS_LABELS: Record<
  ClaudeLiveFreshness,
  ProviderStatusPresentation
> = {
  live: { label: "Live", className: "ok" },
  recent: { label: "Recent", className: "ok" },
  "last-known": { label: "Last known", className: "stale" },
};

function validTime(value: string | undefined): string | undefined {
  if (!value || Number.isNaN(Date.parse(value))) return undefined;
  return value;
}

function isClaudeFiveHourRecent(usage: ProviderUsage, now: Date): boolean {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return false;

  const fiveHour = usage.limits.find(
    (limit) => limit.label.trim().toLowerCase() === "5-hour",
  );
  if (!fiveHour) return false;
  if (
    !Number.isFinite(fiveHour.usedPercent) ||
    fiveHour.usedPercent < 0 ||
    fiveHour.usedPercent > 100
  ) {
    return false;
  }
  const resetAt = validTime(fiveHour.resetAt);
  if (!resetAt || Date.parse(resetAt) <= nowMs) return false;

  // Prefer the qualified 5h confirmation timestamp; old receipts without
  // fiveHourConfirmedAt degrade conservatively to 5h observedAt
  // (fiveHourChangedAt). Generic receiptAt is never used because statusLine
  // hooks can fire without rate_limits.
  const confirmedAt = validTime(usage.claudeStatuslineTimes?.fiveHourConfirmedAt);
  const changedAt = validTime(usage.claudeStatuslineTimes?.fiveHourChangedAt);
  const candidates = [confirmedAt, changedAt]
    .filter((value): value is string => value !== undefined)
    .map((value) => Date.parse(value))
    .filter((ms) => Number.isFinite(ms) && ms <= nowMs);

  if (candidates.length === 0) return false;
  const latestFiveHourMs = Math.max(...candidates);
  return nowMs - latestFiveHourMs <= CLAUDE_WINDOW_FRESH_MS;
}

export function claudeTimesNote(times: ProviderUsage["claudeStatuslineTimes"], now: Date): string {
  const age = (value?: string) => validTime(value) ? formatAge(value!, now) : "Unknown";
  return `Last statusLine event: ${age(times?.receiptAt)} · 5h usage changed: ${age(times?.fiveHourChangedAt)} · 7d usage changed: ${age(times?.sevenDayChangedAt)} · Local event does not confirm a quota refresh`;
}

/**
 * Narrows persisted history to the accounts that are current right now, so
 * predictions can never blend two accounts of one provider (MIC-297 follow-up:
 * replacing a stored credential must not let the new account inherit the old
 * account's burn rates, cycle segmentation, or projections).
 *
 * A provider whose current usage proves an identity admits only observations
 * carrying exactly that identity — its own history, and never the legacy
 * unattributed entries written before attribution existed. Every other
 * provider (no account concept, or attribution unavailable this cycle)
 * admits only unattributed observations, which is exactly the pre-existing
 * single-account behavior.
 */
export function historyForCurrentAccounts(
  history: readonly QuotaObservation[],
  usages: readonly ProviderUsage[],
): QuotaObservation[] {
  const currentIdentity = new Map<string, string>();
  for (const usage of usages) {
    const identity = usage.account?.identity;
    if (typeof identity === "string" && identity.trim() !== "") {
      currentIdentity.set(usage.id, identity);
    }
  }
  return history.filter((observation) => {
    if (observation.providerId === "qwen-token-plan") return false;
    const identity = currentIdentity.get(observation.providerId);
    if (["zai", "opencode-go", "grok"].includes(observation.providerId) && !identity) return false;
    return observation.account === identity;
  });
}

export function predictionKey(providerId: string, windowLabel: string): string {
  return `${providerId}|${windowLabel}`;
}

export function predictionsByIdentity(
  predictions: readonly QuotaPrediction[],
): ReadonlyMap<string, QuotaPrediction> {
  return new Map(
    predictions.map((prediction) => [
      predictionKey(prediction.providerId, prediction.windowLabel),
      prediction,
    ]),
  );
}

/** Applies the product visibility gate independently of engine output. */
export function visiblePrediction(
  usage: ProviderUsage,
  limitUsedPercent: number,
  prediction: QuotaPrediction | undefined,
): QuotaPrediction | undefined {
  if (!prediction || usage.simulated) return undefined;
  if (usage.health === "stale" || usage.health === "unknown") return undefined;
  if (usage.dataFreshness === "stale") return undefined;
  // A freshness verdict we cannot date is indeterminate, and indeterminate
  // data supports no projection: age we cannot read must not look fresh here
  // any more than it may look fresh on the card.
  if (usage.dataFreshness && !validTime(usage.sourceUpdatedAt)) return undefined;
  if (prediction.basis.isStale || prediction.basis.resetExpired) return undefined;
  if (prediction.confidence !== "medium" && prediction.confidence !== "high") {
    return undefined;
  }
  if (!Number.isFinite(limitUsedPercent) || limitUsedPercent >= 100) return undefined;
  return prediction.projectedPercentAtReset === undefined ? undefined : prediction;
}

/**
 * Names the runtime's normalized health for display. `health` is the single
 * verdict the Rust runtime computed; this function only picks the label and
 * visual class — it never reconstructs health from other fields. The
 * freshness branch (`Cached`) stays because a live fetch from a cached
 * source snapshot is exactly a live health with a fresh verdict.
 *
 * Exception (presentation-only): for Claude Code's passive statusLine source,
 * the top status badge and provider icon reflect the 5-hour window's own
 * confirmation recency (15-minute cutoff), independent of 7-day window age.
 * While the runtime reports a live block, that rule gives way to the age of
 * the window the floating bar shows (claudeLiveFreshness): "Live" up to eight
 * minutes, "Recent" after that, and "Last known" only past fifteen minutes
 * when the lane is degraded, the next check is missing or overdue, or the
 * reading is over forty minutes old. Without a dated reading the statusLine
 * rule stands.
 */
export function providerStatusPresentation(
  usage: ProviderUsage,
  now: Date = new Date(),
): ProviderStatusPresentation {
  if (usage.simulated) return { label: "Mock", className: "mock" };
  // A paused account is not a failure and not a live reading: the runtime
  // stopped polling it and the value is frozen. It says so before any
  // freshness verdict, so a frozen reading never wears a live label.
  if (usage.monitoringPaused) {
    return { label: "Monitoring off", className: "paused" };
  }
  if (usage.health === "error") return { label: "Refresh failed", className: "error" };
  if (usage.health === "cooldown") return { label: "Cooldown", className: "error" };
  if (usage.health === "unavailable") return { label: "Unavailable", className: "error" };
  if (baseProviderId(usage.id) === CLAUDE_CODE_PROVIDER_ID) {
    if (usage.health === "unknown") return { label: "Unknown", className: "unknown" };
    const live = claudeLiveFreshness(usage, now);
    if (live) return CLAUDE_LIVE_FRESHNESS_LABELS[live];
    return isClaudeFiveHourRecent(usage, now)
      ? { label: "Recent", className: "ok" }
      : { label: "Last known", className: "stale" };
  }
  if (usage.dataFreshness === "stale") return { label: "Stale", className: "stale" };
  if (usage.dataFreshness || validTime(usage.sourceUpdatedAt)) {
    return usage.dataFreshness === "fresh" && validTime(usage.sourceUpdatedAt)
      ? { label: "Cached", className: "ok" }
      : { label: "Stale", className: "stale" };
  }
  if (usage.health === "stale") return { label: "Stale", className: "stale" };
  if (usage.health === "unknown") return { label: "Unknown", className: "unknown" };
  return { label: "Live", className: "ok" };
}

export function providerSourceNote(
  usage: ProviderUsage,
  now: Date,
  options?: { includeAccount?: boolean },
): string {
  const status = providerStatusPresentation(usage);
  // Masked account attribution (e.g. Grok's xAI account): lets the user tell
  // which account a card describes; the label is masked by the provider layer
  // and is never token material (see AccountAttribution). Surfaces that show
  // the account on a dedicated line opt out here with includeAccount: false.
  const accountNote =
    options?.includeAccount === false ||
    !usage.account?.label ||
    status.label === "Mock"
      ? ""
      : ` · account ${usage.account.label}`;
  const note = sourceNoteText(usage, status, now);
  return note ? `${note}${accountNote}` : accountNote.trimStart();
}

function sourceNoteText(
  usage: ProviderUsage,
  status: ProviderStatusPresentation,
  now: Date,
): string {
  if (status.label === "Mock") return "Deterministic sample data";
  if (usage.id === "claude-code") {
    // A live block replaces the long statusLine explanation with the short
    // live-check note (next check, checking, backoff). Without one — an
    // older runtime — the statusLine explanation stays.
    const liveNote = claudeLiveNote(usage, now);
    if (liveNote) return claudeLiveNoteText(liveNote);
    return claudeTimesNote(usage.claudeStatuslineTimes, now);
  }
  if (status.label === "Unavailable") return "Provider data unavailable";
  if (status.label === "Cooldown") {
    if (usage.limits.length === 0) return "Waiting for the server's retry window";
    const retainedSource = validTime(usage.sourceUpdatedAt) ?? usage.checkedAt;
    return `Cooling down · showing data from ${formatTime(retainedSource)} (${formatAge(retainedSource, now)})`;
  }
  if (status.label === "Refresh failed") {
    if (usage.limits.length === 0) return "No saved provider data";
    // The retained snapshot's own age is the truth: checkedAt is only the
    // last successful read (of a live source or of a cache) and can make an
    // old underlying snapshot look recent.
    const sourceUpdatedAt = validTime(usage.sourceUpdatedAt);
    if (sourceUpdatedAt) {
      return usage.dataFreshness === "stale"
        ? `Refresh failed · stale data from ${formatTime(sourceUpdatedAt)} (${formatAge(sourceUpdatedAt, now)})`
        : `Showing last good data from ${formatTime(sourceUpdatedAt)} (${formatAge(sourceUpdatedAt, now)})`;
    }
    return `Showing last good data from ${formatTime(usage.checkedAt)} (${formatAge(usage.checkedAt, now)})`;
  }
  if (status.label === "Stale") {
    const sourceUpdatedAt = validTime(usage.sourceUpdatedAt);
    return sourceUpdatedAt
      ? `Showing data from ${formatTime(sourceUpdatedAt)}`
      : "Source update time unknown";
  }
  if (status.label === "Unknown") return "Data source unknown";
  if (status.label === "Cached" && usage.sourceUpdatedAt) {
    return `Source updated ${formatAge(usage.sourceUpdatedAt, now)}`;
  }
  return `Checked ${formatTime(usage.checkedAt)}`;
}

/**
 * The floating detail card's source note (v0.8.57): the same reasons
 * `providerSourceNote` states, minus every time or age the card's own
 * "Updated … ago" line now carries, and minus the healthy "Checked <time>"
 * line that line replaces. Notes that say something else — errors,
 * retained-data reasons, unavailable/unknown words — stay; a retained-data
 * note keeps its reason while the card's Updated line carries the time, so
 * no age is stated twice.
 *
 * Only the floating bar's detail card reads this; the dashboard, the
 * wallets popover and provider connections keep `providerSourceNote`.
 */
export function popoverCardNote(usage: ProviderUsage, now: Date): string | null {
  const status = providerStatusPresentation(usage, now);
  if (status.label === "Mock") return "Deterministic sample data";
  if (usage.id === "claude-code") {
    // A live block replaces the long statusLine explanation with the short
    // live-check lines; the card renders those itself (state sentence only,
    // no schedule line). Without one — an older runtime — the statusLine
    // explanation stays.
    return claudeLiveNote(usage, now) ? null : claudeTimesNote(usage.claudeStatuslineTimes, now);
  }
  if (status.label === "Unavailable") return "Provider data unavailable";
  if (status.label === "Cooldown") {
    if (usage.limits.length === 0) return "Waiting for the server's retry window";
    // The card's Updated line carries the retained data's time.
    return "Cooling down · showing retained data";
  }
  if (status.label === "Refresh failed") {
    if (usage.limits.length === 0) return "No saved provider data";
    return usage.dataFreshness === "stale" && validTime(usage.sourceUpdatedAt)
      ? "Refresh failed · stale data"
      : "Showing last good data";
  }
  if (status.label === "Stale") {
    return validTime(usage.sourceUpdatedAt)
      ? "Showing retained data"
      : "Source update time unknown";
  }
  if (status.label === "Unknown") return "Data source unknown";
  // "Cached" stated only an age ("Source updated …") and a healthy entry
  // stated only a check time ("Checked …"); the card's Updated line carries
  // the observation age now, so no note remains.
  return null;
}

/** A cycle is globally successful when at least one real source returned data. */
export function refreshCycleSucceeded(usages: readonly ProviderUsage[]): boolean {
  return usages.some(
    (usage) =>
      !usage.simulated && (usage.health === "live" || usage.health === "stale"),
  );
}

export function predictionBasisLabel(prediction: QuotaPrediction): string {
  const minutes = Math.max(0, Math.round(prediction.basis.fitSpanMinutes));
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  const span = hours > 0
    ? `${hours}h${remainingMinutes > 0 ? ` ${remainingMinutes}m` : ""}`
    : `${Math.max(1, minutes)}m`;
  return `Based on ${prediction.basis.fitSampleCount} samples over ${span}; current reset cycle only`;
}
