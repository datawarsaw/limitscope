import type {
  ClaudeLiveSource,
  ClaudeLiveState,
  ClaudeLiveUsage,
  LimitWindow,
  ProviderUsage,
} from "../types";
import { baseProviderId, CLAUDE_CODE_PROVIDER_ID } from "./providerIds";
import { isUsableQuotaWindow } from "./quotaWindow";

/**
 * Claude Code's live quota presentation.
 *
 * Claude Code reports two subscription windows: the 5-hour session window
 * and the weekly (raw "7-day") allowance. This module owns every rule that
 * is specific to that pair, so the floating bar, its detail card, the main
 * dashboard and the status label all read the same windows the same way:
 *
 * - which of the two windows a surface leads with (claudeWindowPair),
 * - how old the shown reading is (claudeLiveFreshness), and
 * - what the runtime's live check is doing, in plain words
 *   (claudeLiveNote).
 *
 * Every value here is a value the runtime reported. Nothing is averaged,
 * summed, projected or inferred between readings.
 */

const MINUTE_MS = 60_000;

/** True for the Claude Code provider and any account-scoped id of it. */
export function isClaudeProviderId(providerId: string): boolean {
  return baseProviderId(providerId) === CLAUDE_CODE_PROVIDER_ID;
}

const LIVE_STATES: readonly ClaudeLiveState[] = [
  "ok",
  "checking",
  "backoff",
  "unavailable",
];
const LIVE_SOURCES: readonly ClaudeLiveSource[] = ["server", "statusline"];

/** A parseable RFC-3339 stamp, or undefined for anything else. */
function validTime(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

/**
 * The validated live block of a Claude Code entry, or null when the runtime
 * sent none — or sent one that does not match the wire contract.
 *
 * A malformed block is treated as absent: an unreadable state must never
 * pulse the mark, print a schedule or relabel a reading. Only the Claude
 * Code entry can carry one, whatever another provider's payload contains.
 */
export function claudeLiveFor(usage: ProviderUsage): ClaudeLiveUsage | null {
  if (!isClaudeProviderId(usage.id)) return null;
  const raw = usage.claudeLive;
  if (!raw) return null;
  if (!LIVE_STATES.includes(raw.state) || !LIVE_SOURCES.includes(raw.source)) {
    return null;
  }
  const observedAt = validTime(raw.observedAt);
  const nextCheckAt = validTime(raw.nextCheckAt);
  return {
    state: raw.state,
    source: raw.source,
    ...(observedAt ? { observedAt } : {}),
    ...(nextCheckAt ? { nextCheckAt } : {}),
  };
}

export type ClaudeWindowKind = "five-hour" | "weekly";

/**
 * Which of Claude Code's two subscription windows a label names: the 5-hour
 * session window or the weekly allowance (the runtime's raw "7-day" label).
 * Any other label names neither.
 */
export function claudeWindowKind(rawLabel: string): ClaudeWindowKind | null {
  const label = rawLabel.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^5\s*-?\s*(hours?|h)$/.test(label)) return "five-hour";
  if (/^7\s*-?\s*(days?|d)$/.test(label) || label === "weekly") {
    return "weekly";
  }
  return null;
}

/**
 * The bar's short window tag ("5h" / "7d"), so the compact segment can name
 * its window without spending the width a full label needs. Null for a label
 * that names neither Claude window.
 */
export function claudeWindowTag(rawLabel: string): string | null {
  const label = rawLabel.trim().toLowerCase().replace(/\s+/g, " ");
  const sized = /^(\d+)\s*-?\s*(hours?|h|days?|d)$/.exec(label);
  if (sized) return `${sized[1]}${sized[2].startsWith("d") ? "d" : "h"}`;
  return label === "weekly" ? "7d" : null;
}

/**
 * The 5-hour window "has not started" when the runtime reports it at 0% with
 * no reset time: no session is running, so there is no reading to show for
 * it and nothing to count down to. A 0% window that does carry a reset time
 * is a real reading (a started session that has not used anything yet).
 */
export function isClaudeWindowNotStarted(limit: LimitWindow): boolean {
  return (
    claudeWindowKind(limit.label) === "five-hour" &&
    limit.usedPercent === 0 &&
    !validTime(limit.resetAt)
  );
}

/**
 * The wording every surface uses for one of Claude Code's windows, so the
 * bar, its card and the dashboard never name the same window differently:
 * the weekly allowance reads "Weekly" (the bar's detail rows already did),
 * the 5-hour window keeps its raw label. Non-matching labels pass through
 * trimmed, exactly like the floating card's row label did.
 */
export function claudeWindowDisplayLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (/^7(?:\s*-\s*|\s+)days?$/i.test(trimmed) || /^7d$/i.test(trimmed)) {
    return "Weekly";
  }
  return trimmed;
}

/** Claude Code's two windows, paired the way the floating bar shows them. */
export type ClaudeWindowPair = {
  /** The window the bar leads with; undefined when neither is a reading. */
  primary: LimitWindow | undefined;
  /** The other window, when it carries a reading of its own. */
  secondary: LimitWindow | undefined;
  /** The 5-hour window while it has not started (no reading to show). */
  notStarted: LimitWindow | undefined;
};

/**
 * How used the weekly window must be before it leads the bar over the
 * 5-hour window.
 */
export const CLAUDE_WEEKLY_LEADS_AT_PERCENT = 80;

/**
 * The floating bar's Claude Code windows:
 *
 * - The 5-hour window leads. It is the window a working session spends, so
 *   it is the one that moves and the one to watch.
 * - The weekly window takes over once it is at least
 *   CLAUDE_WEEKLY_LEADS_AT_PERCENT used AND more used than the 5-hour
 *   window: a weekly allowance that close to its cap matters more than a
 *   session window that is still fine.
 * - The weekly window also leads when there is no usable 5-hour window:
 *   none was reported, or the one reported has not started.
 *
 * Malformed windows are ignored throughout. The other window is returned as
 * `secondary` only when it is a reading of its own; a 5-hour window that has
 * not started is returned as `notStarted` instead, never as a 0% reading.
 */
export function claudeWindowPair(usage: ProviderUsage): ClaudeWindowPair {
  let fiveHour: LimitWindow | undefined;
  let weekly: LimitWindow | undefined;
  let notStarted: LimitWindow | undefined;
  for (const limit of usage.limits) {
    if (!isUsableQuotaWindow(limit)) continue;
    const kind = claudeWindowKind(limit.label);
    if (kind === "five-hour") {
      if (isClaudeWindowNotStarted(limit)) notStarted ??= limit;
      else fiveHour ??= limit;
    } else if (kind === "weekly") {
      weekly ??= limit;
    }
  }
  const weeklyLeads =
    weekly !== undefined &&
    fiveHour !== undefined &&
    weekly.usedPercent >= CLAUDE_WEEKLY_LEADS_AT_PERCENT &&
    weekly.usedPercent > fiveHour.usedPercent;
  const primary = weeklyLeads ? weekly : (fiveHour ?? weekly);
  return {
    primary,
    secondary:
      primary === fiveHour
        ? weekly
        : primary === weekly
          ? fiveHour
          : undefined,
    notStarted,
  };
}

/** Whether the entry holds at least one real window reading. */
export function claudeHasReading(usage: ProviderUsage): boolean {
  return usage.limits.some(
    (limit) => isUsableQuotaWindow(limit) && !isClaudeWindowNotStarted(limit),
  );
}

/**
 * "Live" for at most this long after the shown window was observed. The
 * live lane's true cadence is about six minutes (the nominal five plus the
 * fetch-anchor margin), so the label must not flip to "Recent" at the end
 * of every healthy cycle.
 */
export const CLAUDE_LIVE_MAX_AGE_MS = 8 * MINUTE_MS;
/**
 * "Last known" needs at least this age: below it the label stays "Recent"
 * even when a condition below holds.
 */
export const CLAUDE_RECENT_MAX_AGE_MS = 15 * MINUTE_MS;
/**
 * Past this age the reading is "Last known" whatever the schedule says — a
 * reading this old is not made current by an imminent check.
 */
export const CLAUDE_LAST_KNOWN_AGE_MS = 40 * MINUTE_MS;
/**
 * A next check this far past its scheduled time counts as overdue.
 */
export const CLAUDE_NEXT_CHECK_OVERDUE_MS = 2 * MINUTE_MS;
/**
 * Clock skew tolerated before a future stamp stops counting as evidence of
 * freshness: a few minutes ahead is a slightly fast clock, hours ahead is
 * not a stamp the UI can trust.
 */
const CLOCK_SKEW_MS = 5 * MINUTE_MS;

export type ClaudeLiveFreshness = "live" | "recent" | "last-known";

/**
 * The time the shown reading is known for: the shown window's own
 * observation time when the runtime dated it, otherwise the live block's.
 * Undefined when the runtime dated nothing.
 */
export function claudeShownObservedAt(
  usage: ProviderUsage,
): string | undefined {
  const live = claudeLiveFor(usage);
  if (!live) return undefined;
  const shown = claudeWindowPair(usage).primary;
  return validTime(shown?.observedAt) ?? validTime(live.observedAt);
}

/**
 * How old the shown Claude Code reading is, from the time it was truly
 * observed. Null when there is no live block, or when nothing dates the
 * reading: the caller then keeps its statusLine-only rule. A stamp from the
 * far future proves nothing and is treated as undated.
 *
 * "Live" up to CLAUDE_LIVE_MAX_AGE_MS, then "Recent". Past
 * CLAUDE_RECENT_MAX_AGE_MS the label is "Last known" only when something is
 * actually wrong or the reading is very old — the lane checks every 15-30
 * minutes while idle by design, and a healthy lane between its checks must
 * not turn amber: the state is backoff/unavailable, the next check is
 * missing or overdue (never while a check is running), or the reading is
 * older than CLAUDE_LAST_KNOWN_AGE_MS. A resting PC waking from sleep keeps
 * "Last known" until its first read: the pre-wake schedule is overdue, or
 * the reading has aged past the very-old threshold.
 */
export function claudeLiveFreshness(
  usage: ProviderUsage,
  now: Date,
): ClaudeLiveFreshness | null {
  const live = claudeLiveFor(usage);
  if (!live) return null;
  const observedAt = claudeShownObservedAt(usage);
  const nowMs = now.getTime();
  if (!observedAt || !Number.isFinite(nowMs)) return null;
  const ageMs = nowMs - Date.parse(observedAt);
  if (ageMs < -CLOCK_SKEW_MS) return null;
  const age = Math.max(0, ageMs);
  if (age <= CLAUDE_LIVE_MAX_AGE_MS) return "live";
  if (age <= CLAUDE_RECENT_MAX_AGE_MS) return "recent";
  const backoffOrUnavailable =
    live.state === "backoff" || live.state === "unavailable";
  const nextCheckAt = validTime(live.nextCheckAt);
  const nextCheckOverdue =
    live.state !== "checking" &&
    (nextCheckAt === undefined ||
      nowMs > Date.parse(nextCheckAt) + CLAUDE_NEXT_CHECK_OVERDUE_MS);
  const veryOld = age > CLAUDE_LAST_KNOWN_AGE_MS;
  return backoffOrUnavailable || nextCheckOverdue || veryOld
    ? "last-known"
    : "recent";
}

/**
 * Plain-English age of one reading: "just now", "2 min ago", "3 hr ago",
 * "2 d ago". Null when the stamp is missing or unreadable — a window the
 * runtime did not date states no age rather than borrowing another's.
 */
export function formatReadingAge(
  iso: string | null | undefined,
  now: Date,
): string | null {
  const at = validTime(iso);
  if (!at) return null;
  const minutes = Math.floor(
    Math.max(0, now.getTime() - Date.parse(at)) / MINUTE_MS,
  );
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/**
 * Time left until the next live check, as the approximation it is ("about
 * 40 sec", "about 4 min", "about 1 hr 20 min"). Null once the stamp has
 * passed or cannot be read: a check that is due gets no countdown.
 */
export function formatNextCheckIn(
  iso: string | null | undefined,
  now: Date,
): string | null {
  const at = validTime(iso);
  if (!at) return null;
  const remainingMs = Date.parse(at) - now.getTime();
  if (!(remainingMs > 0)) return null;
  const seconds = Math.round(remainingMs / 1000);
  if (seconds < 60) return `about ${Math.max(5, Math.round(seconds / 5) * 5)} sec`;
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `about ${hours} hr ${rest} min` : `about ${hours} hr`;
}

/**
 * Two window readings observed within this many milliseconds of each other
 * read as one fresh pair: per-row ages are dropped and a single bottom line
 * states when the pair was updated (see claudeAgePresentation).
 */
export const CLAUDE_AGES_MERGE_WITHIN_MS = 60_000;

export type ClaudeAgeMode = "none" | "rows" | "single";

export type ClaudeAgePresentation = {
  /** "none" without a live block (legacy surfaces state no age), "rows"
   * when each dated window states its own age, "single" when the windows
   * were observed within CLAUDE_AGES_MERGE_WITHIN_MS of each other. */
  mode: ClaudeAgeMode;
  /** The one bottom line in "single" mode, e.g. "Updated 2 min ago · next
   * check in about 4 min"; null otherwise. */
  line: string | null;
};

/**
 * How the two Claude Code windows' observation ages are presented, shared by
 * the detail card and the dashboard so both surfaces follow one rule:
 *
 * - no live block: no ages anywhere ("none") — an older runtime's windows
 *   are undated and the statusLine note stays;
 * - both windows dated within a minute of each other: one bottom line
 *   ("single") instead of per-row ages that wrap onto a second line;
 * - otherwise each dated window states its own age ("rows").
 *
 * `windows` are the surface's window rows (label + optional observedAt) and
 * `shownLabel` the raw label of the window the surface leads with; the
 * single line ages the shown window's own observation (falling back to the
 * live block's), the same stamp the status label reads.
 */
export function claudeAgePresentation(
  live: ClaudeLiveUsage | null,
  windows: readonly { label: string; observedAt?: string }[],
  shownLabel: string | null | undefined,
  now: Date,
): ClaudeAgePresentation {
  if (!live) return { mode: "none", line: null };
  const dated = windows
    .map((window) => validTime(window.observedAt))
    .filter((stamp): stamp is string => stamp !== undefined)
    .map((stamp) => Date.parse(stamp));
  if (dated.length >= 2) {
    const spread = Math.max(...dated) - Math.min(...dated);
    if (spread <= CLAUDE_AGES_MERGE_WITHIN_MS) {
      const shown =
        validTime(
          windows.find((window) => window.label.trim() === shownLabel?.trim())
            ?.observedAt,
        ) ?? validTime(live.observedAt);
      const age = formatReadingAge(shown, now);
      if (age) {
        const next = formatNextCheckIn(live.nextCheckAt, now);
        return {
          mode: "single",
          line: `Updated ${age}${next ? ` · next check in ${next}` : ""}`,
        };
      }
    }
  }
  return { mode: "rows", line: null };
}

/** What the runtime's live check is doing, in the words the UI shows. */
export type ClaudeLiveNote = {
  /** The state sentence; empty while checks are healthy. */
  state: string;
  /** "Next check in about 4 min" / "Next check due now", or null when the
   * runtime states no schedule or a check is already running. */
  nextCheck: string | null;
  /** True while live checks cannot run (the runtime is backing off, or the
   * checks are unavailable): what is shown is a retained reading. */
  degraded: boolean;
};

/** The note as one line of text, for surfaces that show a single sentence. */
export function claudeLiveNoteText(note: ClaudeLiveNote): string {
  return [note.state, note.nextCheck].filter(Boolean).join(" ");
}

/**
 * The live-check note for one validated live block. The sentences state
 * only what the block states: "Showing the last reading." is said solely
 * when there is a reading to show.
 */
export function claudeLiveNoteLines(
  live: ClaudeLiveUsage,
  hasReading: boolean,
  now: Date,
): ClaudeLiveNote {
  const retained = hasReading ? " Showing the last reading." : "";
  let state = "";
  let degraded = false;
  switch (live.state) {
    case "ok":
      break;
    case "checking":
      state = "Checking now…";
      break;
    case "backoff":
      // The state also covers failed checks, so it never claims Claude is
      // limiting anyone: checks are merely slowed down for now.
      state = "Checks are slowed down for now." + retained;
      degraded = true;
      break;
    case "unavailable":
      state = "Live checks aren't available right now." + retained;
      degraded = true;
      break;
  }
  let nextCheck: string | null = null;
  if (live.state !== "checking" && validTime(live.nextCheckAt)) {
    const inText = formatNextCheckIn(live.nextCheckAt, now);
    nextCheck = inText ? `Next check in ${inText}` : "Next check due now";
  }
  return { state, nextCheck, degraded };
}

/**
 * The note that replaces the long statusLine explanation while the runtime
 * reports a live block. Null without one, so the caller keeps today's
 * statusLine note.
 */
export function claudeLiveNote(
  usage: ProviderUsage,
  now: Date,
): ClaudeLiveNote | null {
  const live = claudeLiveFor(usage);
  if (!live) return null;
  return claudeLiveNoteLines(live, claudeHasReading(usage), now);
}
