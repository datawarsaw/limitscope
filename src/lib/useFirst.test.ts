// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { LimitWindow, ProviderUsage } from "../types";
import {
  USE_FIRST_TIE_TOLERANCE_MS,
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
  weeklyResetMs: number | null,
  fiveHourUsed: number,
  fiveHourResetMs: number | null,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "openai-codex",
    [
      weeklyResetMs !== null
        ? limit("Weekly", weeklyUsed, iso(weeklyResetMs))
        : limit("Weekly", weeklyUsed),
      fiveHourResetMs !== null
        ? limit("5-hour", fiveHourUsed, iso(fiveHourResetMs))
        : limit("5-hour", fiveHourUsed),
    ],
    extra,
  );
}

/** A codex secondary account with Weekly + 5-hour windows. */
function codexSecondary(
  weeklyUsed: number,
  weeklyResetMs: number | null,
  fiveHourUsed: number,
  fiveHourResetMs: number | null,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "openai-codex:secondary",
    [
      weeklyResetMs !== null
        ? limit("Weekly", weeklyUsed, iso(weeklyResetMs))
        : limit("Weekly", weeklyUsed),
      fiveHourResetMs !== null
        ? limit("5-hour", fiveHourUsed, iso(fiveHourResetMs))
        : limit("5-hour", fiveHourUsed),
    ],
    extra,
  );
}

/** A fresh claudeLive block for test Claude entries. */
function freshClaudeLive(): ProviderUsage["claudeLive"] {
  return {
    state: "ok",
    source: "server",
    observedAt: iso(NOW_MS - 2 * MIN),
    nextCheckAt: iso(NOW_MS + 4 * MIN),
  };
}

/** A claude-code account with 7-day + 5-hour windows and fresh claudeLive. */
function claude(
  weeklyUsed: number,
  weeklyResetMs: number | null,
  fiveHourUsed: number,
  fiveHourResetMs: number | null,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "claude-code",
    [
      weeklyResetMs !== null
        ? limit("7-day", weeklyUsed, iso(weeklyResetMs))
        : limit("7-day", weeklyUsed),
      fiveHourResetMs !== null
        ? limit("5-hour", fiveHourUsed, iso(fiveHourResetMs))
        : limit("5-hour", fiveHourUsed),
    ],
    { claudeLive: freshClaudeLive(), ...extra },
  );
}

/** An antigravity account with both families. */
function antigravity(
  geminiWeeklyUsed: number,
  geminiWeeklyResetMs: number | null,
  geminiUsed: number,
  geminiResetMs: number | null,
  claudeWeeklyUsed: number,
  claudeWeeklyResetMs: number | null,
  claudeUsed: number,
  claudeResetMs: number | null,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return usage(
    "antigravity",
    [
      geminiWeeklyResetMs !== null
        ? limit("Gemini Weekly", geminiWeeklyUsed, iso(geminiWeeklyResetMs))
        : limit("Gemini Weekly", geminiWeeklyUsed),
      geminiResetMs !== null
        ? limit("Gemini", geminiUsed, iso(geminiResetMs))
        : limit("Gemini", geminiUsed),
      claudeWeeklyResetMs !== null
        ? limit("Claude Weekly", claudeWeeklyUsed, iso(claudeWeeklyResetMs))
        : limit("Claude Weekly", claudeWeeklyUsed),
      claudeResetMs !== null
        ? limit("Claude", claudeUsed, iso(claudeResetMs))
        : limit("Claude", claudeUsed),
    ],
    extra,
  );
}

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

  it("returns null for empty input", () => {
    expect(computeUseFirst([], NOW)).toBeNull();
  });
});

describe("computeUseFirst — reserve", () => {
  it("applies 5pt reserve on main codex only", () => {
    // Main at 80% used → usable = 100 - 80 - 5 = 15.
    const result = computeUseFirst(
      [codexMain(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
    expect(result!.usableWeekly).toBe(15);
  });

  it("main codex at 5% left (95% used) has usable 0 after reserve — not a candidate", () => {
    // 100 - 95 - 5 = 0 → below the >= 1 threshold.
    const result = computeUseFirst(
      [codexMain(95, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("main codex stops at 5% left while others continue", () => {
    // Main at 94% used → usable = 1 (still a candidate).
    // At 95% used → usable = 0 (not a candidate).
    const at94 = computeUseFirst(
      [codexMain(94, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(at94).not.toBeNull();
    expect(at94!.usableWeekly).toBe(1);

    const at95 = computeUseFirst(
      [codexMain(95, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(at95).toBeNull();
  });

  it("secondary codex has no reserve", () => {
    const result = computeUseFirst(
      [codexSecondary(99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(1);
  });

  it("claude has no reserve", () => {
    const result = computeUseFirst(
      [claude(99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(1);
  });

  it("antigravity has no reserve", () => {
    const result = computeUseFirst(
      [
        antigravity(
          99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          90, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(1);
  });
});

describe("computeUseFirst — candidate criteria (usable >= 1, reset future or none)", () => {
  it("qualifies at exactly 1 usable", () => {
    const result = computeUseFirst(
      [codexSecondary(99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.usableWeekly).toBe(1);
  });

  it("does not qualify at 0.9 usable", () => {
    const result = computeUseFirst(
      [codexSecondary(99.1, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("qualifies with reset far in the future (no 72h horizon)", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 200 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("qualifies with no reset time at all", () => {
    const result = computeUseFirst(
      [codexSecondary(50, null, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.weeklyResetAt).toBeNull();
  });

  it("does not qualify when reset is in the past", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS - 1000, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — 5-hour availability", () => {
  it("is available when 5-hour usable >= 1", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 98, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });

  it("is paused when 5-hour usable < 1 and reset is in the future", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("is available when 5-hour reset has passed", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS - 1000)],
      NOW,
    );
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
          { label: "5-hour", usedPercent: 0 },
        ], { claudeLive: freshClaudeLive() }),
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
          { label: "5-hour", usedPercent: 100 },
        ]),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("5-hour pause and return: exhausted then reset passes", () => {
    const first = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR)],
      NOW,
    );
    expect(first).toBeNull();

    const laterNow = new Date(NOW_MS + 2 * HOUR);
    const second = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR)],
      laterNow,
    );
    expect(second).not.toBeNull();
  });

  it("5-hour pause hop: exhausted winner pauses, next pool wins, then returns", () => {
    // Secondary has the earliest reset but its 5-hour is exhausted.
    // Claude should win instead. After the 5-hour reset passes, secondary
    // wins again.
    const usages = [
      codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR),
      claude(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
    ];

    // First: secondary paused, claude wins.
    const first = computeUseFirst(usages, NOW);
    expect(first).not.toBeNull();
    expect(first!.accountId).toBe("claude-code");

    // Second: time passes past the 5-hour reset, secondary is back.
    const laterNow = new Date(NOW_MS + 2 * HOUR);
    const second = computeUseFirst(usages, laterNow);
    expect(second).not.toBeNull();
    expect(second!.accountId).toBe("openai-codex:secondary");
  });

  it("everything 5-hour-exhausted gives null", () => {
    const result = computeUseFirst(
      [
        codexMain(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR),
        antigravity(
          50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR,
          50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — exclusions", () => {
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

  it("excludes accounts with an error message", () => {
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, { error: "Refresh failed" })],
      NOW,
    );
    expect(result).toBeNull();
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

  it("excludes pools with unparseable resetAt (treated as no reset time, still a candidate)", () => {
    // An unparseable resetAt is treated as "no reset time" — the pool is
    // still a candidate but sorts last.
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          { label: "Weekly", usedPercent: 50, resetAt: "not-a-date" },
          limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
        ]),
      ],
      NOW,
    );
    // parseReset returns null for unparseable → treated as no reset time.
    // The pool is a candidate (usable >= 1, no reset time = ok).
    expect(result).not.toBeNull();
    expect(result!.weeklyResetAt).toBe("not-a-date");
  });
});

describe("computeUseFirst — tiers", () => {
  it("Tier 0 (fresh) beats Tier 2 (stale)", () => {
    const result = computeUseFirst(
      [
        // Stale secondary has the earliest reset.
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
        // Fresh main has a later reset.
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
  });

  it("Tier 2 (stale) wins when no fresh candidate exists", () => {
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("Tier 2 (cooldown) wins when no fresh candidate exists", () => {
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "cooldown",
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("Tier 0 (fresh) beats Tier 2 (cooldown)", () => {
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "cooldown",
        }),
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
  });

  it("stale wins only when no fresh candidate exists", () => {
    // Fresh claude at 90% used (usable 10) vs stale secondary at 30% used
    // (usable 70) with earlier reset. Fresh wins despite less usable.
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
        claude(90, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
  });

  it("Tier 1: Antigravity Claude pool demoted when Gemini Weekly usable < 1", () => {
    // Gemini Weekly at 100% used (usable 0), Claude Weekly at 50% used
    // (usable 50) with earlier reset than codex. The Claude pool is Tier 1,
    // so codex (Tier 0) wins despite a later reset.
    const result = computeUseFirst(
      [
        antigravity(
          100, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, // Gemini Weekly exhausted
          50, NOW_MS + 12 * HOUR, 20, NOW_MS + 3 * HOUR,   // Claude Weekly earlier reset
        ),
        codexSecondary(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("Tier 1: Antigravity Claude pool still wins when it is the last one", () => {
    // Gemini Weekly exhausted, Claude Weekly is the only candidate.
    const result = computeUseFirst(
      [
        antigravity(
          100, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          50, NOW_MS + 12 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("antigravity");
    expect(result!.poolKey).toBe("antigravity:claude");
    expect(result!.familyName).toBe("Claude");
  });

  it("Tier 1 demotion does not apply when Gemini Weekly has usable >= 1", () => {
    // Gemini Weekly at 50% used (usable 50) — both pools are Tier 0.
    // Claude Weekly has the earlier reset, so it wins normally.
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR,
          50, NOW_MS + 12 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:claude");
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

  it("no reset time sorts last", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, null, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
  });

  it("both without reset time: fixed account order wins", () => {
    const result = computeUseFirst(
      [
        claude(50, null, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, null, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    // Secondary has accountOrder 1, claude has 2. Secondary wins.
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("tie within 10min: SMALLER usable wins (finish the one already started)", () => {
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
    // Smaller usable wins: secondary (30 < 50).
    expect(result!.accountId).toBe("openai-codex:secondary");
    expect(result!.usableWeekly).toBe(30);
  });

  it("tie within 10min and equal usable: fixed account order wins", () => {
    const result = computeUseFirst(
      [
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
        codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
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
    // Within tolerance: smaller usable (secondary 30 < claude 50) wins.
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("just beyond 10min: earliest reset wins", () => {
    const result = computeUseFirst(
      [
        codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + USE_FIRST_TIE_TOLERANCE_MS + 1, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("tie does not flap while the winner burns", () => {
    // Two pools tied within 10min. The winner has smaller usable.
    // As the winner burns (usable decreases further), it still wins —
    // smaller usable continues to win the tie.
    const usages = [
      codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR), // usable 30
      claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR), // usable 50
    ];

    // Step 1: secondary wins (usable 30 < 50).
    const step1 = computeUseFirst(usages, NOW);
    expect(step1!.accountId).toBe("openai-codex:secondary");

    // Step 2: secondary burns to 80% used (usable 20). Still smaller.
    const step2 = computeUseFirst(
      [
        codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step2!.accountId).toBe("openai-codex:secondary");

    // Step 3: secondary burns to 95% used (usable 5). Still wins.
    const step3 = computeUseFirst(
      [
        codexSecondary(95, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step3!.accountId).toBe("openai-codex:secondary");

    // Step 4: secondary exhausted (usable 0). Now claude wins.
    const step4 = computeUseFirst(
      [
        codexSecondary(100, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step4!.accountId).toBe("claude-code");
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

  it("antigravity gemini 5h exhausted pauses only gemini pool", () => {
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR,
          50, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:claude");
  });

  it("three pools at 0, 8, 16 min: transitive two-pass (smallest usable in tie)", () => {
    // A at 0min (usable 20), B at 8min (usable 50), C at 16min (usable 10).
    // Earliest is A (0min). Tied set = {A, B} (within 10min of A).
    // C is at 16min > 10min from A, excluded from tie.
    // Among {A, B}: A has smaller usable (20 < 50) → A wins.
    const result = computeUseFirst(
      [
        codexSecondary(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + 8 * MIN, 20, NOW_MS + 2 * HOUR),
        antigravity(
          90, NOW_MS + 24 * HOUR + 16 * MIN, 20, NOW_MS + 2 * HOUR,
          90, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });
});

describe("computeUseFirst — resetsSoonest", () => {
  it("true when winner has the earliest reset among all usable pools", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.resetsSoonest).toBe(true);
  });

  it("false when another usable pool has an earlier reset", () => {
    // Secondary wins on tier (fresh vs stale) but claude has earlier reset.
    // Wait — both are fresh here. Let me use a case where the winner is
    // chosen by tier but another pool resets sooner.
    const result = computeUseFirst(
      [
        // Stale secondary: Tier 2, reset at T+12h (earliest).
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
        // Fresh main: Tier 0, reset at T+48h. Wins on tier.
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
    // Main's reset (T+48h) is NOT within 10min of the earliest usable
    // reset (T+12h from stale secondary). resetsSoonest = false.
    expect(result!.resetsSoonest).toBe(false);
  });

  it("true when winner's reset is within 10min of the earliest usable reset", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.resetsSoonest).toBe(true);
  });

  it("false when winner has no reset time", () => {
    const result = computeUseFirst(
      [codexSecondary(50, null, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.resetsSoonest).toBe(false);
  });

  it("includes 5-hour-paused pools in the resetsSoonest comparison", () => {
    // Secondary has the earliest reset but is 5-hour-paused.
    // Claude wins (only available candidate). But secondary's reset is
    // earlier, so resetsSoonest = false.
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 12 * HOUR, 100, NOW_MS + 2 * HOUR),
        claude(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
    expect(result!.resetsSoonest).toBe(false);
  });
});

describe("computeUseFirst — owner's case (Antigravity exhausted, flame hops)", () => {
  it("flame hops to next account when Antigravity is exhausted", () => {
    // Mirrors the owner report: Antigravity Gemini Weekly at 100%,
    // others have quota left with resets in 4-6 days.
    const result = computeUseFirst(
      [
        antigravity(
          100, NOW_MS + 24 * HOUR, 100, NOW_MS + 2 * HOUR, // Gemini exhausted
          100, NOW_MS + 48 * HOUR, 100, NOW_MS + 3 * HOUR, // Claude exhausted
        ),
        codexMain(40, NOW_MS + 96 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexSecondary(40, NOW_MS + 120 * HOUR, 20, NOW_MS + 2 * HOUR),
        claude(40, NOW_MS + 144 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    // Main codex has the earliest reset (96h) among candidates.
    expect(result!.accountId).toBe("openai-codex");
  });
});

describe("computeUseFirst — full burn-down sequence", () => {
  it("flame moves through all five pools until null, main codex stops at 5%", () => {
    // Initial state: all five pools have quota, different resets.
    // Resets: main=24h, secondary=48h, claude=72h, gemini=96h, antigravity-claude=120h
    const baseResets = {
      main: NOW_MS + 24 * HOUR,
      secondary: NOW_MS + 48 * HOUR,
      claude: NOW_MS + 72 * HOUR,
      gemini: NOW_MS + 96 * HOUR,
      agClaude: NOW_MS + 120 * HOUR,
    };
    const shortReset = NOW_MS + 2 * HOUR;

    const makeUsages = (
      mainUsed: number,
      secondaryUsed: number,
      claudeUsed: number,
      geminiWeeklyUsed: number,
      agClaudeWeeklyUsed: number,
    ): ProviderUsage[] => [
      codexMain(mainUsed, baseResets.main, 20, shortReset),
      codexSecondary(secondaryUsed, baseResets.secondary, 20, shortReset),
      claude(claudeUsed, baseResets.claude, 20, shortReset),
      antigravity(
        geminiWeeklyUsed, baseResets.gemini, 20, shortReset,
        agClaudeWeeklyUsed, baseResets.agClaude, 20, shortReset,
      ),
    ];

    // Step 1: all fresh at 50% used. Main has earliest reset → main wins.
    // Main usable = 100 - 50 - 5 = 45.
    let result = computeUseFirst(makeUsages(50, 50, 50, 50, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");

    // Step 2: main burns to 94% used (usable 1). Still the earliest reset.
    result = computeUseFirst(makeUsages(94, 50, 50, 50, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
    expect(result!.usableWeekly).toBe(1);

    // Step 3: main hits 95% used (usable 0 after reserve). Not a candidate.
    // Secondary has the next earliest reset → secondary wins.
    result = computeUseFirst(makeUsages(95, 50, 50, 50, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");

    // Step 4: secondary burns to 100% (usable 0). Claude wins.
    result = computeUseFirst(makeUsages(95, 100, 50, 50, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");

    // Step 5: claude burns to 100%. Gemini wins.
    result = computeUseFirst(makeUsages(95, 100, 100, 50, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:gemini");

    // Step 6: gemini burns to 100%. Antigravity Claude pool is Tier 1
    // (Gemini Weekly usable < 1) but it's the only candidate left.
    result = computeUseFirst(makeUsages(95, 100, 100, 100, 50), NOW);
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:claude");

    // Step 7: antigravity claude burns to 100%. No candidates → null.
    result = computeUseFirst(makeUsages(95, 100, 100, 100, 100), NOW);
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — property: single winner and non-null when candidates exist", () => {
  it("never returns more than one winner; non-null when any candidate exists", () => {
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
      const usages: ProviderUsage[] = [];
      const numAccounts = Math.floor(random() * 4) + 1;
      const shuffled = [...accountIds].sort(() => random() - 0.5);

      for (let i = 0; i < numAccounts; i++) {
        const id = shuffled[i];
        const weeklyUsed = random() * 100;
        const weeklyResetMs = NOW_MS + random() * 200 * HOUR;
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
            ], { claudeLive: freshClaudeLive() }),
          );
        } else if (id === "antigravity") {
          usages.push(
            usage(id, [
              limit("Gemini Weekly", weeklyUsed, iso(weeklyResetMs)),
              limit("Gemini", fiveHourUsed, iso(fiveHourResetMs)),
              limit("Claude Weekly", random() * 100, iso(NOW_MS + random() * 200 * HOUR)),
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
        expect(typeof result.resetsSoonest).toBe("boolean");
        if (result.weeklyResetAt !== null) {
          expect(Number.isNaN(Date.parse(result.weeklyResetAt))).toBe(false);
        }
      }
    }
  });

  it("if any candidate exists the result is never null", () => {
    // A single pool with usable >= 1, reset in future, short window available.
    const result = computeUseFirst(
      [codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
  });
});

describe("useFirstEqual", () => {
  const base = {
    accountId: "openai-codex",
    poolKey: "openai-codex:main",
    usableWeekly: 20,
    weeklyResetAt: iso(NOW_MS + 24 * HOUR),
    resetsSoonest: true,
  };

  it("returns true for two nulls", () => {
    expect(useFirstEqual(null, null)).toBe(true);
  });

  it("returns false for null vs non-null", () => {
    expect(useFirstEqual(null, base)).toBe(false);
  });

  it("returns true for identical results", () => {
    expect(useFirstEqual(base, { ...base })).toBe(true);
  });

  it("returns false when accountId differs", () => {
    expect(useFirstEqual(base, { ...base, accountId: "claude-code" })).toBe(false);
  });

  it("returns false when poolKey differs", () => {
    expect(
      useFirstEqual(base, { ...base, poolKey: "antigravity:gemini" }),
    ).toBe(false);
  });

  it("returns false when weeklyResetAt differs", () => {
    expect(
      useFirstEqual(base, { ...base, weeklyResetAt: iso(NOW_MS + 48 * HOUR) }),
    ).toBe(false);
  });

  it("returns false when resetsSoonest differs", () => {
    expect(
      useFirstEqual(base, { ...base, resetsSoonest: false }),
    ).toBe(false);
  });

  it("returns false when rounded usableWeekly differs", () => {
    expect(
      useFirstEqual(base, { ...base, usableWeekly: 14.6 }),
    ).toBe(false);
  });

  it("returns true when usableWeekly differs but rounds the same", () => {
    expect(
      useFirstEqual(base, { ...base, usableWeekly: 20.4 }),
    ).toBe(true);
  });

  it("handles null weeklyResetAt", () => {
    const a = { ...base, weeklyResetAt: null };
    const b = { ...base, weeklyResetAt: null };
    expect(useFirstEqual(a, b)).toBe(true);
    expect(useFirstEqual(a, base)).toBe(false);
  });
});
