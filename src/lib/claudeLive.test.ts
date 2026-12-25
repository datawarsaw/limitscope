import { describe, expect, it } from "vitest";
import type { LimitWindow, ProviderUsage } from "../types";
import {
  CLAUDE_AGES_MERGE_WITHIN_MS,
  CLAUDE_LAST_KNOWN_AGE_MS,
  CLAUDE_LIVE_MAX_AGE_MS,
  CLAUDE_RECENT_MAX_AGE_MS,
  CLAUDE_WEEKLY_LEADS_AT_PERCENT,
  claudeAgePresentation,
  claudeHasReading,
  claudeLiveFor,
  claudeLiveFreshness,
  claudeLiveNote,
  claudeLiveNoteLines,
  claudeLiveNoteText,
  claudeShownObservedAt,
  claudeWindowDisplayLabel,
  claudeWindowKind,
  claudeWindowPair,
  claudeWindowTag,
  formatNextCheckIn,
  formatReadingAge,
  isClaudeProviderId,
  isClaudeWindowNotStarted,
} from "./claudeLive";

const NOW = new Date("2026-11-17T12:00:00.000Z");
const MIN = 60_000;

function iso(ms: number): string {
  return new Date(NOW.getTime() + ms).toISOString();
}

function limit(label: string, usedPercent: number, extra: Partial<LimitWindow> = {}): LimitWindow {
  return { label, usedPercent, ...extra };
}

function usage(limits: LimitWindow[], extra: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "claude-code",
    name: "Claude Code",
    status: "ok",
    health: "live",
    checkedAt: iso(0),
    limits,
    ...extra,
  };
}

const fiveHour = (usedPercent: number, extra: Partial<LimitWindow> = {}) =>
  limit("5-hour", usedPercent, { resetAt: iso(3 * 60 * MIN), ...extra });
const weekly = (usedPercent: number, extra: Partial<LimitWindow> = {}) =>
  limit("7-day", usedPercent, { resetAt: iso(76 * 60 * MIN), ...extra });

describe("isClaudeProviderId", () => {
  it("matches the base id and account-scoped ids, and no other provider", () => {
    expect(isClaudeProviderId("claude-code")).toBe(true);
    expect(isClaudeProviderId("claude-code:secondary")).toBe(true);
    expect(isClaudeProviderId("openai-codex")).toBe(false);
  });
});

describe("claudeLiveFor", () => {
  it("returns null for another provider, even one carrying a live block", () => {
    expect(
      claudeLiveFor(
        usage([], { id: "openai-codex", claudeLive: { state: "ok", source: "server" } }),
      ),
    ).toBeNull();
  });

  it("returns null when the runtime sent no block", () => {
    expect(claudeLiveFor(usage([]))).toBeNull();
  });

  it("treats a malformed block as absent", () => {
    expect(
      claudeLiveFor(usage([], { claudeLive: { state: "bogus", source: "server" } as never })),
    ).toBeNull();
    expect(
      claudeLiveFor(usage([], { claudeLive: { state: "ok", source: "bogus" } as never })),
    ).toBeNull();
  });

  it("keeps a valid block and drops unreadable stamps", () => {
    expect(
      claudeLiveFor(
        usage([], {
          claudeLive: {
            state: "backoff",
            source: "statusline",
            observedAt: "not-a-date",
            nextCheckAt: iso(4 * MIN),
          },
        }),
      ),
    ).toEqual({ state: "backoff", source: "statusline", nextCheckAt: iso(4 * MIN) });
  });
});

describe("claudeWindowKind and claudeWindowTag", () => {
  it("names the 5-hour window and its short tag", () => {
    for (const label of ["5-hour", "5 hours", "5h", "5-Hour"]) {
      expect(claudeWindowKind(label), label).toBe("five-hour");
      expect(claudeWindowTag(label), label).toBe("5h");
    }
  });

  it("names the weekly window and its short tag", () => {
    for (const label of ["7-day", "7 days", "7d", "weekly", "Weekly"]) {
      expect(claudeWindowKind(label), label).toBe("weekly");
      expect(claudeWindowTag(label), label).toBe("7d");
    }
  });

  it("names neither window for any other label", () => {
    expect(claudeWindowKind("30-day")).toBeNull();
    expect(claudeWindowKind("Tokens")).toBeNull();
    expect(claudeWindowTag("Tokens")).toBeNull();
  });
});

describe("isClaudeWindowNotStarted", () => {
  it("is true only for a 5-hour window at 0% with no reset time", () => {
    expect(isClaudeWindowNotStarted(limit("5-hour", 0))).toBe(true);
    expect(isClaudeWindowNotStarted(limit("5-hour", 0, { resetAt: "invalid" }))).toBe(true);
    expect(isClaudeWindowNotStarted(fiveHour(0))).toBe(false);
    expect(isClaudeWindowNotStarted(fiveHour(12))).toBe(false);
    expect(isClaudeWindowNotStarted(limit("7-day", 0))).toBe(false);
  });
});

describe("claudeWindowPair", () => {
  it("leads with the 5-hour window while the weekly window is under the takeover threshold", () => {
    const pair = claudeWindowPair(usage([fiveHour(23.5), weekly(41.2)]));
    expect(pair.primary?.label).toBe("5-hour");
    expect(pair.secondary?.label).toBe("7-day");
    expect(pair.notStarted).toBeUndefined();
  });

  it("lets the weekly window take over at 80% used and more used than the 5-hour window", () => {
    expect(CLAUDE_WEEKLY_LEADS_AT_PERCENT).toBe(80);
    const pair = claudeWindowPair(usage([fiveHour(46), weekly(86.3)]));
    expect(pair.primary?.label).toBe("7-day");
    expect(pair.secondary?.label).toBe("5-hour");
  });

  it("keeps the 5-hour window leading when the weekly window is not more used", () => {
    const pair = claudeWindowPair(usage([fiveHour(90), weekly(86.3)]));
    expect(pair.primary?.label).toBe("5-hour");
  });

  it("keeps the 5-hour window leading just under the threshold", () => {
    const pair = claudeWindowPair(usage([fiveHour(10), weekly(79.9)]));
    expect(pair.primary?.label).toBe("5-hour");
  });

  it("lets the weekly window lead when no 5-hour window was reported", () => {
    const pair = claudeWindowPair(usage([weekly(38)]));
    expect(pair.primary?.label).toBe("7-day");
    expect(pair.secondary).toBeUndefined();
  });

  it("treats a not-started 5-hour window as no reading, never as 0%", () => {
    const notStarted = limit("5-hour", 0);
    const pair = claudeWindowPair(usage([notStarted, weekly(38)]));
    expect(pair.primary?.label).toBe("7-day");
    expect(pair.secondary).toBeUndefined();
    expect(pair.notStarted).toBe(notStarted);
  });

  it("reads a 0% 5-hour window with a reset time as a started session", () => {
    const pair = claudeWindowPair(usage([fiveHour(0), weekly(38)]));
    expect(pair.primary?.label).toBe("5-hour");
    expect(pair.secondary?.label).toBe("7-day");
    expect(pair.notStarted).toBeUndefined();
  });

  it("ignores malformed windows", () => {
    const pair = claudeWindowPair(
      usage([limit("5-hour", 150), limit("", 10), weekly(38)]),
    );
    expect(pair.primary?.label).toBe("7-day");
  });
});

describe("claudeHasReading", () => {
  it("is false when the only 5-hour window has not started", () => {
    expect(claudeHasReading(usage([limit("5-hour", 0)]))).toBe(false);
    expect(claudeHasReading(usage([]))).toBe(false);
    expect(claudeHasReading(usage([fiveHour(0)]))).toBe(true);
  });
});

describe("claudeShownObservedAt and claudeLiveFreshness", () => {
  const live = (extra: Partial<NonNullable<ProviderUsage["claudeLive"]>> = {}) => ({
    state: "ok" as const,
    source: "server" as const,
    ...extra,
  });

  it("prefers the shown window's own observation time over the live block's", () => {
    const entry = usage(
      [fiveHour(23.5, { observedAt: iso(-3 * MIN) }), weekly(41.2, { observedAt: iso(-30 * MIN) })],
      { claudeLive: live({ observedAt: iso(-2 * MIN) }) },
    );
    expect(claudeShownObservedAt(entry)).toBe(iso(-3 * MIN));
  });

  it("falls back to the live block's observation time when the window is undated", () => {
    const entry = usage([fiveHour(23.5), weekly(41.2)], {
      claudeLive: live({ observedAt: iso(-2 * MIN) }),
    });
    expect(claudeShownObservedAt(entry)).toBe(iso(-2 * MIN));
  });

  it("is undefined without a live block", () => {
    expect(claudeShownObservedAt(usage([fiveHour(23.5, { observedAt: iso(-3 * MIN) })]))).toBeUndefined();
  });

  it("labels the shown reading Live, Recent, then Last known once a condition holds", () => {
    const at = (ageMs: number) =>
      usage([fiveHour(23.5, { observedAt: iso(-ageMs) })], {
        claudeLive: live({ observedAt: iso(-ageMs) }),
      });
    expect(claudeLiveFreshness(at(0), NOW)).toBe("live");
    expect(claudeLiveFreshness(at(CLAUDE_LIVE_MAX_AGE_MS), NOW)).toBe("live");
    expect(claudeLiveFreshness(at(CLAUDE_LIVE_MAX_AGE_MS + 1), NOW)).toBe("recent");
    expect(claudeLiveFreshness(at(CLAUDE_RECENT_MAX_AGE_MS), NOW)).toBe("recent");
    expect(claudeLiveFreshness(at(CLAUDE_RECENT_MAX_AGE_MS + 1), NOW)).toBe("last-known");
  });

  it("measures the age of the window the bar shows, not the other one", () => {
    // The weekly window leads here, and it is the stale one.
    const entry = usage(
      [fiveHour(46, { observedAt: iso(-1 * MIN) }), weekly(86.3, { observedAt: iso(-30 * MIN) })],
      { claudeLive: live({ observedAt: iso(-1 * MIN) }) },
    );
    expect(claudeLiveFreshness(entry, NOW)).toBe("last-known");
  });

  it("returns null without a live block, without any dated reading, or for a far-future stamp", () => {
    expect(claudeLiveFreshness(usage([fiveHour(23.5)]), NOW)).toBeNull();
    expect(
      claudeLiveFreshness(usage([fiveHour(23.5)], { claudeLive: live() }), NOW),
    ).toBeNull();
    expect(
      claudeLiveFreshness(
        usage([fiveHour(23.5, { observedAt: iso(60 * MIN) })], {
          claudeLive: live({ observedAt: iso(60 * MIN) }),
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it("tolerates a slightly fast clock as fresh", () => {
    const entry = usage([fiveHour(23.5, { observedAt: iso(3 * MIN) })], {
      claudeLive: live({ observedAt: iso(3 * MIN) }),
    });
    expect(claudeLiveFreshness(entry, NOW)).toBe("live");
  });
});

describe("claudeLiveFreshness last-known rule", () => {
  const live = (extra: Partial<NonNullable<ProviderUsage["claudeLive"]>> = {}) => ({
    state: "ok" as const,
    source: "server" as const,
    ...extra,
  });
  const at = (
    ageMs: number,
    liveExtra: Partial<NonNullable<ProviderUsage["claudeLive"]>> = {},
  ) =>
    usage([fiveHour(23.5, { observedAt: iso(-ageMs) })], {
      claudeLive: live({ observedAt: iso(-ageMs), ...liveExtra }),
    });

  it("keeps a healthy idle lane Recent between its 15-30 minute checks", () => {
    // 20 minutes old, next check scheduled in 10: nothing is wrong.
    expect(
      claudeLiveFreshness(at(20 * MIN, { nextCheckAt: iso(10 * MIN) }), NOW),
    ).toBe("recent");
  });

  it("stays Live at seven minutes under the eight-minute live age", () => {
    expect(claudeLiveFreshness(at(7 * MIN, { nextCheckAt: iso(5 * MIN) }), NOW)).toBe("live");
    expect(
      claudeLiveFreshness(at(CLAUDE_LIVE_MAX_AGE_MS, { nextCheckAt: iso(5 * MIN) }), NOW),
    ).toBe("live");
    expect(
      claudeLiveFreshness(at(CLAUDE_LIVE_MAX_AGE_MS + 1, { nextCheckAt: iso(5 * MIN) }), NOW),
    ).toBe("recent");
  });

  it("keeps Recent at the fifteen-minute boundary while the schedule is healthy", () => {
    expect(
      claudeLiveFreshness(at(CLAUDE_RECENT_MAX_AGE_MS, { nextCheckAt: iso(10 * MIN) }), NOW),
    ).toBe("recent");
    expect(
      claudeLiveFreshness(at(CLAUDE_RECENT_MAX_AGE_MS + 1, { nextCheckAt: iso(10 * MIN) }), NOW),
    ).toBe("recent");
  });

  it("marks Last known when the lane is backing off past fifteen minutes", () => {
    expect(
      claudeLiveFreshness(at(22 * MIN, { state: "backoff", nextCheckAt: iso(12 * MIN) }), NOW),
    ).toBe("last-known");
  });

  it("marks Last known when the lane is unavailable", () => {
    expect(claudeLiveFreshness(at(20 * MIN, { state: "unavailable" }), NOW)).toBe("last-known");
  });

  it("marks Last known only once the next check is more than two minutes overdue", () => {
    expect(
      claudeLiveFreshness(at(20 * MIN, { nextCheckAt: iso(-(2 * MIN + 1)) }), NOW),
    ).toBe("last-known");
    expect(claudeLiveFreshness(at(20 * MIN, { nextCheckAt: iso(-2 * MIN) }), NOW)).toBe("recent");
  });

  it("treats a missing or unreadable next check as overdue outside a check", () => {
    expect(claudeLiveFreshness(at(20 * MIN), NOW)).toBe("last-known");
    expect(claudeLiveFreshness(at(20 * MIN, { nextCheckAt: "not-a-date" }), NOW)).toBe(
      "last-known",
    );
  });

  it("does not mark Last known while a check is running", () => {
    expect(claudeLiveFreshness(at(20 * MIN, { state: "checking" }), NOW)).toBe("recent");
  });

  it("marks Last known past forty minutes whatever the schedule says", () => {
    expect(
      claudeLiveFreshness(at(CLAUDE_LAST_KNOWN_AGE_MS + 1, { nextCheckAt: iso(MIN) }), NOW),
    ).toBe("last-known");
    expect(
      claudeLiveFreshness(at(CLAUDE_LAST_KNOWN_AGE_MS, { nextCheckAt: iso(MIN) }), NOW),
    ).toBe("recent");
  });

  it("keeps a resting PC waking from sleep at Last known until the first read", () => {
    // The pre-wake snapshot: the scheduled check passed while asleep.
    expect(claudeLiveFreshness(at(20 * MIN, { nextCheckAt: iso(-5 * MIN) }), NOW)).toBe(
      "last-known",
    );
    // The post-resume publish: the one-shot read is a minute away, but the
    // reading has aged past the very-old threshold.
    expect(claudeLiveFreshness(at(50 * MIN, { nextCheckAt: iso(MIN) }), NOW)).toBe("last-known");
    // The first read lands: a fresh observation reads Live again.
    expect(claudeLiveFreshness(at(0, { nextCheckAt: iso(6 * MIN) }), NOW)).toBe("live");
  });
});

describe("formatReadingAge", () => {
  it("states the age in plain words", () => {
    expect(formatReadingAge(iso(0), NOW)).toBe("just now");
    expect(formatReadingAge(iso(-30_000), NOW)).toBe("just now");
    expect(formatReadingAge(iso(-2 * MIN), NOW)).toBe("2 min ago");
    expect(formatReadingAge(iso(-3 * 60 * MIN), NOW)).toBe("3 hr ago");
    expect(formatReadingAge(iso(-2 * 24 * 60 * MIN), NOW)).toBe("2 d ago");
  });

  it("states no age for a missing or unreadable stamp", () => {
    expect(formatReadingAge(null, NOW)).toBeNull();
    expect(formatReadingAge(undefined, NOW)).toBeNull();
    expect(formatReadingAge("not-a-date", NOW)).toBeNull();
  });
});

describe("formatNextCheckIn", () => {
  it("approximates the wait in plain words", () => {
    expect(formatNextCheckIn(iso(40_000), NOW)).toBe("about 40 sec");
    expect(formatNextCheckIn(iso(4 * MIN), NOW)).toBe("about 4 min");
    expect(formatNextCheckIn(iso(80 * MIN), NOW)).toBe("about 1 hr 20 min");
    expect(formatNextCheckIn(iso(2 * 60 * MIN), NOW)).toBe("about 2 hr");
  });

  it("states no countdown once the check is due or the stamp is unreadable", () => {
    expect(formatNextCheckIn(iso(-MIN), NOW)).toBeNull();
    expect(formatNextCheckIn(iso(0), NOW)).toBeNull();
    expect(formatNextCheckIn("not-a-date", NOW)).toBeNull();
    expect(formatNextCheckIn(undefined, NOW)).toBeNull();
  });
});

describe("claudeLiveNoteLines", () => {
  const live = (state: "ok" | "checking" | "backoff" | "unavailable", extra: object = {}) => ({
    state,
    source: "server" as const,
    ...extra,
  });

  it("states only the next check while checks are healthy", () => {
    const note = claudeLiveNoteLines(live("ok", { nextCheckAt: iso(4 * MIN) }), true, NOW);
    expect(note).toEqual({
      state: "",
      nextCheck: "Next check in about 4 min",
      degraded: false,
    });
    expect(claudeLiveNoteText(note)).toBe("Next check in about 4 min");
  });

  it("says a check is due now once the schedule has passed", () => {
    const note = claudeLiveNoteLines(live("ok", { nextCheckAt: iso(-MIN) }), true, NOW);
    expect(note.nextCheck).toBe("Next check due now");
  });

  it("says a check is running, with no schedule, while checking", () => {
    const note = claudeLiveNoteLines(
      live("checking", { nextCheckAt: iso(4 * MIN) }),
      true,
      NOW,
    );
    expect(note.state).toBe("Checking now…");
    expect(note.nextCheck).toBeNull();
    expect(note.degraded).toBe(false);
  });

  it("states the backoff in one plain line, with the retained reading", () => {
    const note = claudeLiveNoteLines(
      live("backoff", { nextCheckAt: iso(12 * MIN) }),
      true,
      NOW,
    );
    expect(note.state).toBe("Checks are slowed down for now. Showing the last reading.");
    expect(note.nextCheck).toBe("Next check in about 12 min");
    expect(note.degraded).toBe(true);
  });

  it("omits the retained-reading sentence when there is no reading to show", () => {
    const note = claudeLiveNoteLines(live("backoff"), false, NOW);
    expect(note.state).toBe("Checks are slowed down for now.");
  });

  it("states when live checks are unavailable", () => {
    const note = claudeLiveNoteLines(live("unavailable"), true, NOW);
    expect(note.state).toBe("Live checks aren't available right now. Showing the last reading.");
    expect(note.degraded).toBe(true);
  });
});

describe("claudeLiveNote", () => {
  it("is null without a live block, so the caller keeps the statusLine note", () => {
    expect(claudeLiveNote(usage([fiveHour(23.5)]), NOW)).toBeNull();
  });

  it("builds the note from the runtime's block", () => {
    const entry = usage([fiveHour(23.5)], {
      claudeLive: { state: "ok", source: "server", nextCheckAt: iso(4 * MIN) },
    });
    expect(claudeLiveNoteText(claudeLiveNote(entry, NOW)!)).toBe("Next check in about 4 min");
  });
});

describe("claudeWindowDisplayLabel", () => {
  it("words the weekly window Weekly and keeps the 5-hour window's raw label", () => {
    expect(claudeWindowDisplayLabel("7-day")).toBe("Weekly");
    expect(claudeWindowDisplayLabel("7-day ")).toBe("Weekly");
    expect(claudeWindowDisplayLabel("7d")).toBe("Weekly");
    expect(claudeWindowDisplayLabel("7 days")).toBe("Weekly");
    expect(claudeWindowDisplayLabel("5-hour")).toBe("5-hour");
    expect(claudeWindowDisplayLabel(" 5-hour ")).toBe("5-hour");
  });

  it("passes any other label through trimmed", () => {
    expect(claudeWindowDisplayLabel("Tokens")).toBe("Tokens");
  });
});

describe("claudeAgePresentation", () => {
  const live = (extra: object = {}) => ({
    state: "ok" as const,
    source: "server" as const,
    ...extra,
  });
  const windows = (
    fiveHourAgoMs: number | null,
    weeklyAgoMs: number | null,
  ) => [
    {
      label: "5-hour",
      ...(fiveHourAgoMs !== null ? { observedAt: iso(-fiveHourAgoMs) } : {}),
    },
    {
      label: "7-day",
      ...(weeklyAgoMs !== null ? { observedAt: iso(-weeklyAgoMs) } : {}),
    },
  ];

  it("is none without a live block", () => {
    expect(claudeAgePresentation(null, windows(2 * MIN, 2 * MIN), "5-hour", NOW)).toEqual({
      mode: "none",
      line: null,
    });
  });

  it("merges both windows into one bottom line when observed within a minute", () => {
    expect(CLAUDE_AGES_MERGE_WITHIN_MS).toBe(60_000);
    const pres = claudeAgePresentation(
      live({ observedAt: iso(-2 * MIN), nextCheckAt: iso(4 * MIN) }),
      windows(2 * MIN, 2 * MIN),
      "5-hour",
      NOW,
    );
    expect(pres.mode).toBe("single");
    expect(pres.line).toBe("Updated 2 min ago · next check in about 4 min");
  });

  it("merges at exactly one minute apart and keeps rows beyond it", () => {
    const atBoundary = claudeAgePresentation(
      live({ observedAt: iso(-2 * MIN) }),
      windows(2 * MIN, 3 * MIN),
      "5-hour",
      NOW,
    );
    expect(atBoundary.mode).toBe("single");
    const beyond = claudeAgePresentation(
      live({ observedAt: iso(-2 * MIN) }),
      windows(2 * MIN, 3 * MIN + 1),
      "5-hour",
      NOW,
    );
    expect(beyond).toEqual({ mode: "rows", line: null });
  });

  it("ages the shown window, falling back to the live block's stamp", () => {
    const pres = claudeAgePresentation(
      live({ observedAt: iso(-5 * MIN), nextCheckAt: iso(4 * MIN) }),
      windows(2 * MIN, 2 * MIN + 30_000),
      "7-day",
      NOW,
    );
    // The shown window is the weekly one, observed 2.5 min ago -> "2 min ago".
    expect(pres.line).toBe("Updated 2 min ago · next check in about 4 min");
    const undatedShown = claudeAgePresentation(
      live({ observedAt: iso(-5 * MIN) }),
      [
        { label: "5-hour" },
        { label: "7-day", observedAt: iso(-5 * MIN) },
        { label: "5-hour", observedAt: iso(-5 * MIN) },
      ],
      "5-hour",
      NOW,
    );
    expect(undatedShown.mode).toBe("single");
    expect(undatedShown.line).toBe("Updated 5 min ago");
  });

  it("omits the next-check part when no schedule is stated", () => {
    const pres = claudeAgePresentation(
      live({ observedAt: iso(-2 * MIN) }),
      windows(2 * MIN, 2 * MIN),
      "5-hour",
      NOW,
    );
    expect(pres.line).toBe("Updated 2 min ago");
  });

  it("keeps per-row ages when the windows were observed further apart or only one is dated", () => {
    expect(
      claudeAgePresentation(live(), windows(2 * MIN, 9 * MIN), "5-hour", NOW).mode,
    ).toBe("rows");
    expect(
      claudeAgePresentation(live(), windows(2 * MIN, null), "5-hour", NOW).mode,
    ).toBe("rows");
    expect(claudeAgePresentation(live(), windows(null, null), "5-hour", NOW).mode).toBe(
      "rows",
    );
  });
});
