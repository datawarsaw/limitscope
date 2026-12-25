// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import type { LimitWindow, ProviderUsage } from "../types";
import {
  USE_FIRST_MAX_RESET_HORIZON_MS,
  USE_FIRST_MIN_USABLE_WEEKLY,
  USE_FIRST_SAME_WINDOW_TOLERANCE_MS,
  USE_FIRST_STORAGE_KEY,
  USE_FIRST_TIE_TOLERANCE_MS,
  clearUseFirstMemory,
  computeUseFirst,
  useFirstEqual,
} from "./useFirst";

const NOW = new Date("2026-01-15T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function limit(
  label: string,
  usedPercent: number,
  resetAt?: string,
): LimitWindow {
  return resetAt
    ? { label, usedPercent, resetAt }
    : { label, usedPercent };
}

function usage(
  id: string,
  limits: LimitWindow[],
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return {
    id,
    name: id,
    status: "ok",
    health: "live",
    checkedAt: iso(NOW_MS),
    limits,
    ...extra,
  };
}

/** A codex main account with Weekly + 5-hour windows. */
function codexMain(
  weeklyUsed: number,
  weeklyResetMs: number,
  fiveHourUsed: number,
  fiveHourResetMs: number,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "openai-codex",
    [
      limit("Weekly", weeklyUsed, iso(weeklyResetMs)),
      limit("5-hour", fiveHourUsed, iso(fiveHourResetMs)),
    ],
    extra,
  );
}

/** A codex secondary account with Weekly + 5-hour windows. */
function codexSecondary(
  weeklyUsed: number,
  weeklyResetMs: number,
  fiveHourUsed: number,
  fiveHourResetMs: number,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "openai-codex:secondary",
    [
      limit("Weekly", weeklyUsed, iso(weeklyResetMs)),
      limit("5-hour", fiveHourUsed, iso(fiveHourResetMs)),
    ],
    extra,
  );
}

/** A claude-code account with 7-day + 5-hour windows. */
function claude(
  weeklyUsed: number,
  weeklyResetMs: number,
  fiveHourUsed: number,
  fiveHourResetMs: number,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "claude-code",
    [
      limit("7-day", weeklyUsed, iso(weeklyResetMs)),
      limit("5-hour", fiveHourUsed, iso(fiveHourResetMs)),
    ],
    extra,
  );
}

/** An antigravity account with both families. */
function antigravity(
  geminiWeeklyUsed: number,
  geminiWeeklyResetMs: number,
  geminiUsed: number,
  geminiResetMs: number,
  claudeWeeklyUsed: number,
  claudeWeeklyResetMs: number,
  claudeUsed: number,
  claudeResetMs: number,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "antigravity",
    [
      limit("Gemini Weekly", geminiWeeklyUsed, iso(geminiWeeklyResetMs)),
      limit("Gemini", geminiUsed, iso(geminiResetMs)),
      limit("Claude Weekly", claudeWeeklyUsed, iso(claudeWeeklyResetMs)),
      limit("Claude", claudeUsed, iso(claudeResetMs)),
    ],
    extra,
  );
}

beforeEach(() => {
  clearUseFirstMemory();
  try {
    localStorage.clear();
  } catch {
    // Ignore.
  }
});

describe("computeUseFirst — account scope", () => {
  it("considers only the four named accounts", () => {
    const result = computeUseFirst(
      [
        usage("zai", [limit("Weekly", 10, iso(NOW_MS + 24 * HOUR))]),
        usage("grok", [limit("Weekly credits", 10, iso(NOW_MS + 24 * HOUR))]),
        usage("opencode-go", [limit("30-day", 10, iso(NOW_MS + 24 * HOUR))]),
        usage("mistral", [limit("Vibe Budget", 10, iso(NOW_MS + 24 * HOUR))]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("ignores simulated providers", () => {
    const result = computeUseFirst(
      [
        usage(
          "openai-codex",
          [
            limit("Weekly", 50, iso(NOW_MS + 24 * HOUR)),
            limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
          ],
          { simulated: true },
        ),
      ],
      NOW,
    );
    // Simulated providers are filtered upstream; if one reaches here it
    // still has the right id so it would match. The upstream filter is the
    // guard. This test pins that the module does not special-case simulated.
    expect(result).not.toBeNull();
  });
});

describe("computeUseFirst — reserve", () => {
  it("applies 5pt reserve on main codex only", () => {
    // Main at 80% used → usable = 100 - 80 - 5 = 15 (exactly at threshold).
    const result = computeUseFirst(
      [codexMain(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
    expect(result!.usableWeekly).toBe(15);
  });

  it("main codex at 20.0 left (80.0 used) qualifies with reserve", () => {
    // 100 - 80.0 - 5 = 15.0 → exactly at the 15 threshold.
    const result = computeUseFirst(
      [codexMain(80.0, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBeCloseTo(15.0, 5);
  });

  it("main codex at 19.9 left (80.1 used) does NOT qualify with reserve", () => {
    // 100 - 80.1 - 5 = 14.9 → below the 15 threshold.
    const result = computeUseFirst(
      [codexMain(80.1, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("secondary codex has no reserve — 85% used still qualifies", () => {
    // 100 - 85 - 0 = 15 → exactly at threshold.
    const result = computeUseFirst(
      [codexSecondary(85, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(15);
  });

  it("claude has no reserve", () => {
    const result = computeUseFirst(
      [claude(85, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(15);
  });

  it("antigravity has no reserve", () => {
    const result = computeUseFirst(
      [
        antigravity(
          85, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          90, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(15);
  });
});

describe("computeUseFirst — 72h horizon boundary", () => {
  it("qualifies at exactly 72h", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + USE_FIRST_MAX_RESET_HORIZON_MS, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("does not qualify at 72h + 1ms", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + USE_FIRST_MAX_RESET_HORIZON_MS + 1, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("does not qualify when reset is in the past", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS - 1000, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — 15% usable threshold", () => {
  it("qualifies at exactly 15 usable", () => {
    const result = computeUseFirst(
      [codexSecondary(85, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(USE_FIRST_MIN_USABLE_WEEKLY);
  });

  it("does not qualify at 14.9 usable", () => {
    const result = computeUseFirst(
      [codexSecondary(85.1, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — sticky eligibility", () => {
  it("stays eligible below 15 down to 1 after qualifying", () => {
    // First computation: qualifies at 20 usable (80% used).
    const first = computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(first).not.toBeNull();

    // Second computation at a later time: usable dropped to 10 (90% used),
    // below the 15 threshold but above the sticky floor of 1.
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(90, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      laterNow,
    );
    expect(second).not.toBeNull();
    expect(second!.accountId).toBe("openai-codex:secondary");
    expect(second!.usableWeekly).toBe(10);
  });

  it("loses eligibility when usable drops below 1", () => {
    // First: qualifies at 20 usable.
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // Second: usable = 0.5 (99.5% used), below the sticky floor.
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(99.5, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      laterNow,
    );
    expect(second).toBeNull();
  });

  it("sticky eligibility ends at exactly 1 usable", () => {
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // usable = 1.0 (99% used) → still eligible (>= 1).
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      laterNow,
    );
    expect(second).not.toBeNull();
    expect(second!.usableWeekly).toBe(1);
  });

  it("loses eligibility at 0.9 usable", () => {
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(99.1, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      laterNow,
    );
    expect(second).toBeNull();
  });

  it("a new weekly window clears sticky eligibility", () => {
    // Qualify on window A (reset at T+24h).
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // New window B (reset at T+48h, more than 5 min from A). Even with
    // usable >= 15, the sticky memory is for window A, not B. But fresh
    // qualification should still apply since usable >= 15 and within 72h.
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(80, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR)],
      laterNow,
    );
    // Fresh qualification: 48h - 1h = 47h away, within 72h, usable 20 >= 15.
    expect(second).not.toBeNull();
  });

  it("sticky does not apply to a different window beyond 5min tolerance", () => {
    // Qualify on window A (reset at T+24h).
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // Window B reset is 10 min later — beyond the 5min same-window
    // tolerance. With usable at 10 (below 15), fresh qualification fails
    // and sticky should not apply.
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [
        codexSecondary(
          90,
          NOW_MS + 24 * HOUR + USE_FIRST_SAME_WINDOW_TOLERANCE_MS + 60_000,
          20,
          NOW_MS + 2 * HOUR,
        ),
      ],
      laterNow,
    );
    expect(second).toBeNull();
  });

  it("sticky applies within 5min reset tolerance", () => {
    // Qualify on window A (reset at T+24h).
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // Window A' reset is 4 min later — within the 5min tolerance. With
    // usable at 10 (below 15), sticky should keep it eligible.
    const laterNow = new Date(NOW_MS + 1 * HOUR);
    const second = computeUseFirst(
      [
        codexSecondary(
          90,
          NOW_MS + 24 * HOUR + 4 * MIN,
          20,
          NOW_MS + 2 * HOUR,
        ),
      ],
      laterNow,
    );
    expect(second).not.toBeNull();
    expect(second!.usableWeekly).toBe(10);
  });

  it("drops sticky entries whose reset has passed", () => {
    // Qualify on a window that resets soon.
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 1 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    // Move past the reset. The entry should be pruned.
    const laterNow = new Date(NOW_MS + 2 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR)],
      laterNow,
    );
    // Fresh qualification on the new window (48h - 2h = 46h away, usable 50).
    expect(second).not.toBeNull();
  });
});

describe("computeUseFirst — 5-hour availability", () => {
  it("is available when 5-hour usable >= 1", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 98, NOW_MS + 2 * HOUR)],
      NOW,
    );
    // 5h usable = 100 - 98 - 0 = 2 >= 1 → available.
    expect(result).not.toBeNull();
  });

  it("is paused when 5-hour usable < 1 and reset is in the future", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR)],
      NOW,
    );
    // 5h usable = 0 < 1, reset in future → paused.
    expect(result).toBeNull();
  });

  it("is available when 5-hour reset has passed", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS - 1000)],
      NOW,
    );
    // 5h usable = 0 < 1 but reset passed → available.
    expect(result).not.toBeNull();
  });

  it("is available when 5-hour window is absent", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          limit("Weekly", 50, iso(NOW_MS + 24 * HOUR)),
        ]),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("is available when Claude 5-hour is not started", () => {
    const result = computeUseFirst(
      [
        usage("claude-code", [
          limit("7-day", 50, iso(NOW_MS + 24 * HOUR)),
          { label: "5-hour", usedPercent: 0 }, // not started: 0%, no reset
        ]),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("pauses when 5-hour is exhausted with no reset time", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          limit("Weekly", 50, iso(NOW_MS + 24 * HOUR)),
          { label: "5-hour", usedPercent: 100 }, // exhausted, no reset
        ]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("5-hour pause and return: exhausted then reset passes", () => {
    // First: 5h exhausted, reset in future → paused.
    const first = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR)],
      NOW,
    );
    expect(first).toBeNull();

    // Second: time passes, 5h reset has passed → available again.
    const laterNow = new Date(NOW_MS + 2 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR)],
      laterNow,
    );
    expect(second).not.toBeNull();
  });
});

describe("computeUseFirst — freshness exclusions", () => {
  it("excludes error accounts", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { health: "error" })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes unavailable accounts", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { health: "unavailable" })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes paused accounts", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { monitoringPaused: true })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes stale accounts", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { health: "stale" })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes accounts with stale dataFreshness", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { dataFreshness: "stale" })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes accounts with an error message", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { error: "Refresh failed" })],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes Claude when freshness is last-known", () => {
    const result = computeUseFirst(
      [
        claude(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          claudeLive: {
            state: "backoff",
            source: "server",
            observedAt: iso(NOW_MS - 60 * MIN), // 60 min ago → last-known
          },
        }),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("includes Claude when freshness is recent", () => {
    const result = computeUseFirst(
      [
        claude(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          claudeLive: {
            state: "ok",
            source: "server",
            observedAt: iso(NOW_MS - 10 * MIN), // 10 min ago → recent
            nextCheckAt: iso(NOW_MS + 5 * MIN),
          },
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("includes Claude when freshness is live", () => {
    const result = computeUseFirst(
      [
        claude(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          claudeLive: {
            state: "ok",
            source: "server",
            observedAt: iso(NOW_MS - 2 * MIN), // 2 min ago → live
            nextCheckAt: iso(NOW_MS + 4 * MIN),
          },
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("excludes pools with non-finite usedPercent", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          { label: "Weekly", usedPercent: NaN, resetAt: iso(NOW_MS + 24 * HOUR) },
          limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
        ]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes pools with unparseable resetAt", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          { label: "Weekly", usedPercent: 50, resetAt: "not-a-date" },
          limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
        ]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("excludes pools with missing resetAt", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          { label: "Weekly", usedPercent: 50 },
          limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
        ]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — winner selection", () => {
  it("picks the earliest weekly reset", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
  });

  it("tie within 10min: larger usable wins", () => {
    const result = computeUseFirst(
      [
        // Secondary: reset at T+24h, usable 30 (70% used).
        codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        // Claude: reset at T+24h+5min (within 10min), usable 50 (50% used).
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
    expect(result!.usableWeekly).toBe(50);
  });

  it("tie within 10min and equal usable: fixed account order wins", () => {
    const result = computeUseFirst(
      [
        // Claude has accountOrder 2, secondary has accountOrder 1.
        // Secondary wins on order when usable is equal.
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("resets beyond 10min apart: earliest wins regardless of usable", () => {
    const result = computeUseFirst(
      [
        // Secondary: earlier reset but lower usable.
        codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        // Claude: later reset (beyond 10min) but higher usable.
        claude(30, NOW_MS + 24 * HOUR + 11 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("exactly 10min apart is within tie tolerance", () => {
    const result = computeUseFirst(
      [
        codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + USE_FIRST_TIE_TOLERANCE_MS, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    // Within tolerance: larger usable (Claude 50 > secondary 30) wins.
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
  });

  it("just beyond 10min: earliest reset wins", () => {
    const result = computeUseFirst(
      [
        codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + USE_FIRST_TIE_TOLERANCE_MS + 1, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    // Beyond tolerance: earliest reset (secondary) wins.
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("antigravity gemini pool can win", () => {
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          60, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("antigravity");
    expect(result!.poolKey).toBe("antigravity:gemini");
    expect(result!.familyName).toBe("Gemini");
  });

  it("antigravity claude pool can win", () => {
    const result = computeUseFirst(
      [
        antigravity(
          60, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR,
          50, NOW_MS + 24 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("antigravity");
    expect(result!.poolKey).toBe("antigravity:claude");
    expect(result!.familyName).toBe("Claude");
  });

  it("antigravity gemini 5h exhausted pauses only gemini pool", () => {
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR, // gemini 5h exhausted
          50, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,  // claude family fine
        ),
      ],
      NOW,
    );
    // Gemini pool is paused (5h exhausted), Claude pool wins.
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:claude");
  });

  it("returns null when no pool qualifies (normal state)", () => {
    const result = computeUseFirst(
      [
        codexSecondary(95, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR), // usable 5 < 15
        claude(98, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR), // usable 2 < 15
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(computeUseFirst([], NOW)).toBeNull();
  });
});

describe("computeUseFirst — localStorage persistence", () => {
  it("persists qualification to localStorage", () => {
    computeUseFirst(
      [codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );

    const raw = localStorage.getItem(USE_FIRST_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].poolKey).toBe("openai-codex:secondary");
  });

  it("survives corrupt localStorage gracefully", () => {
    localStorage.setItem(USE_FIRST_STORAGE_KEY, "not json{{{");
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("survives wrong-shape localStorage gracefully", () => {
    localStorage.setItem(USE_FIRST_STORAGE_KEY, JSON.stringify({ foo: "bar" }));
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("survives entries with invalid resetAt in localStorage", () => {
    localStorage.setItem(
      USE_FIRST_STORAGE_KEY,
      JSON.stringify({
        entries: [
          { poolKey: "openai-codex:secondary", resetAt: "invalid" },
          { poolKey: "claude-code:main", resetAt: iso(NOW_MS + 24 * HOUR) },
        ],
      }),
    );
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("falls back to in-memory when localStorage throws", () => {
    const originalGetItem = Storage.prototype.getItem;
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.getItem = () => {
      throw new Error("denied");
    };
    Storage.prototype.setItem = () => {
      throw new Error("denied");
    };
    try {
      const result = computeUseFirst(
        [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
        NOW,
      );
      expect(result).not.toBeNull();
    } finally {
      Storage.prototype.getItem = originalGetItem;
      Storage.prototype.setItem = originalSetItem;
    }
  });
});

describe("computeUseFirst — property: single winner always", () => {
  it("never returns more than one winner across random inputs", () => {
    // Property-style: generate random snapshots and verify at most one
    // winner is returned, and the winner is always one of the input accounts.
    const accountIds = [
      "openai-codex",
      "openai-codex:secondary",
      "claude-code",
      "antigravity",
    ];
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    for (let iteration = 0; iteration < 500; iteration++) {
      clearUseFirstMemory();
      const usages: ProviderUsage[] = [];
      const numAccounts = Math.floor(random() * 4) + 1;
      const shuffled = [...accountIds].sort(() => random() - 0.5);

      for (let i = 0; i < numAccounts; i++) {
        const id = shuffled[i];
        const weeklyUsed = random() * 100;
        const weeklyResetMs = NOW_MS + random() * 100 * HOUR;
        const fiveHourUsed = random() * 100;
        const fiveHourResetMs = NOW_MS + random() * 6 * HOUR;

        if (id === "openai-codex" || id === "openai-codex:secondary") {
          usages.push(
            usage(id, [
              limit("Weekly", weeklyUsed, iso(weeklyResetMs)),
              limit("5-hour", fiveHourUsed, iso(fiveHourResetMs)),
            ]),
          );
        } else if (id === "claude-code") {
          usages.push(
            usage(id, [
              limit("7-day", weeklyUsed, iso(weeklyResetMs)),
              limit("5-hour", fiveHourUsed, iso(fiveHourResetMs)),
            ]),
          );
        } else if (id === "antigravity") {
          usages.push(
            usage(id, [
              limit("Gemini Weekly", weeklyUsed, iso(weeklyResetMs)),
              limit("Gemini", fiveHourUsed, iso(fiveHourResetMs)),
              limit("Claude Weekly", random() * 100, iso(NOW_MS + random() * 100 * HOUR)),
              limit("Claude", random() * 100, iso(NOW_MS + random() * 6 * HOUR)),
            ]),
          );
        }
      }

      const result = computeUseFirst(usages, NOW);
      if (result !== null) {
        expect(accountIds).toContain(result.accountId);
        expect(typeof result.poolKey).toBe("string");
        expect(Number.isFinite(result.usableWeekly)).toBe(true);
        expect(Number.isNaN(Date.parse(result.weeklyResetAt))).toBe(false);
      }
    }
  });
});

describe("useFirstEqual", () => {
  it("returns true for two nulls", () => {
    expect(useFirstEqual(null, null)).toBe(true);
  });

  it("returns false for null vs non-null", () => {
    expect(
      useFirstEqual(null, {
        accountId: "openai-codex",
        poolKey: "openai-codex:main",
        usableWeekly: 20,
        weeklyResetAt: iso(NOW_MS + 24 * HOUR),
      }),
    ).toBe(false);
  });

  it("returns true for identical results", () => {
    const a = {
      accountId: "openai-codex",
      poolKey: "openai-codex:main",
      usableWeekly: 20,
      weeklyResetAt: iso(NOW_MS + 24 * HOUR),
    };
    const b = { ...a };
    expect(useFirstEqual(a, b)).toBe(true);
  });

  it("returns false when accountId differs", () => {
    const a = {
      accountId: "openai-codex",
      poolKey: "openai-codex:main",
      usableWeekly: 20,
      weeklyResetAt: iso(NOW_MS + 24 * HOUR),
    };
    const b = { ...a, accountId: "claude-code" };
    expect(useFirstEqual(a, b)).toBe(false);
  });

  it("returns false when poolKey differs (antigravity families)", () => {
    const a = {
      accountId: "antigravity",
      poolKey: "antigravity:gemini",
      usableWeekly: 20,
      weeklyResetAt: iso(NOW_MS + 24 * HOUR),
    };
    const b = { ...a, poolKey: "antigravity:claude" };
    expect(useFirstEqual(a, b)).toBe(false);
  });
});
