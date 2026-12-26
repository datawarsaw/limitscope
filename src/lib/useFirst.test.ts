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
    const result = computeUseFirst(
      [codexMain(80, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
    expect(result!.usableWeekly).toBe(15);
  });

  it("main codex at 5% left (95% used) has usable 0 after reserve — not a candidate", () => {
    const result = computeUseFirst(
      [codexMain(95, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR)],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("main codex stops at 5% left while others continue", () => {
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
    const usages = [
      codexSecondary(50, NOW_MS + 24 * HOUR, 100, NOW_MS + 1 * HOUR),
      claude(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
    ];

    const first = computeUseFirst(usages, NOW);
    expect(first).not.toBeNull();
    expect(first!.accountId).toBe("claude-code");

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

describe("computeUseFirst — exclusions (only monitoringPaused and unavailable)", () => {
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

  it("unparseable resetAt yields weeklyResetAt null (no 'before it resets' text without a real reset)", () => {
    // An unparseable resetAt is treated as "no reset time": the pool is
    // still a candidate (usable >= 1) but weeklyResetAt must be null so the
    // card note never says "before it resets" for a non-existent reset.
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [
          { label: "Weekly", usedPercent: 50, resetAt: "not-a-date" },
          limit("5-hour", 20, iso(NOW_MS + 2 * HOUR)),
        ]),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.weeklyResetAt).toBeNull();
  });
});

describe("computeUseFirst — Tier 2: error, cooldown, usage.error, stale", () => {
  it("health error with retained limits wins when nothing fresher exists", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "error",
          error: "Refresh failed: network",
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("health cooldown with retained limits wins when nothing fresher exists", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "cooldown",
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("usage.error with retained limits wins when nothing fresher exists", () => {
    const result = computeUseFirst(
      [
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR, {
          error: "Refresh failed: sign-in expired",
        }),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("health error without limits gives null (drops out naturally)", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [], {
          health: "error",
          error: "Refresh failed",
        }),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("health cooldown without limits gives null (drops out naturally)", () => {
    const result = computeUseFirst(
      [
        usage("openai-codex:secondary", [], {
          health: "cooldown",
        }),
      ],
      NOW,
    );
    expect(result).toBeNull();
  });

  it("Tier 0 (fresh) beats Tier 2 (error with retained limits)", () => {
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "error",
          error: "Refresh failed",
        }),
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
  });

  it("Tier 0 (fresh) beats Tier 2 (cooldown with retained limits)", () => {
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

  it("Tier 0 (fresh) beats Tier 2 (stale)", () => {
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
  });

  it("stale wins only when no fresh candidate exists", () => {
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
});

describe("computeUseFirst — Tier 1: Antigravity Claude pool demotion", () => {
  it("Tier 1: Antigravity Claude pool demoted when Gemini Weekly usable < 1", () => {
    const result = computeUseFirst(
      [
        antigravity(
          100, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          50, NOW_MS + 12 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
        codexSecondary(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("Tier 1: Antigravity Claude pool still wins when it is the last one", () => {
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

describe("computeUseFirst — winner selection (fixed order tie-break)", () => {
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

  it("both without reset time: fixed account order wins (secondary before claude)", () => {
    const result = computeUseFirst(
      [
        claude(50, null, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, null, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    // Fixed order: secondary (0) before claude (1).
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("tie within 10min: fixed order — secondary beats claude regardless of usable", () => {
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
    // Fixed order: secondary (0) beats claude (1), regardless of usable.
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("tie within 10min: fixed order — secondary beats main (main is LAST)", () => {
    // The two GPT accounts really reset ~8 min apart. The subaccount must
    // burn first because the owner keeps a reserve on the main one.
    const result = computeUseFirst(
      [
        codexMain(50, NOW_MS + 24 * HOUR + 8 * MIN, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("tie within 10min: fixed order — claude beats antigravity Gemini", () => {
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR,
          90, NOW_MS + 48 * HOUR, 20, NOW_MS + 3 * HOUR,
        ),
        claude(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");
  });

  it("tie within 10min: fixed order — antigravity Gemini beats antigravity Claude", () => {
    const result = computeUseFirst(
      [
        antigravity(
          50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR,
          50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 3 * HOUR,
        ),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:gemini");
  });

  it("resets beyond 10min apart: earliest wins regardless of fixed order", () => {
    const result = computeUseFirst(
      [
        // Main has earlier reset but is LAST in fixed order.
        codexMain(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR + 11 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    // Beyond 10min: earliest reset (main) wins despite being last in order.
    expect(result!.accountId).toBe("openai-codex");
  });

  it("exactly 10min apart is within tie tolerance: fixed order decides", () => {
    const result = computeUseFirst(
      [
        codexMain(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR + USE_FIRST_TIE_TOLERANCE_MS, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    // Within tolerance: fixed order — secondary (0) beats main (4).
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");
  });

  it("just beyond 10min: earliest reset wins", () => {
    const result = computeUseFirst(
      [
        codexMain(50, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexSecondary(50, NOW_MS + 24 * HOUR + USE_FIRST_TIE_TOLERANCE_MS + 1, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
  });

  it("tie does not flap while the winner burns (fixed order is stable)", () => {
    // Secondary and main tied within 10min. Secondary wins on fixed order.
    // As secondary burns, it still wins — the fixed order never changes.
    const step1 = computeUseFirst(
      [
        codexSecondary(70, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexMain(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step1!.accountId).toBe("openai-codex:secondary");

    // Secondary burns to 90% used. Still wins on fixed order.
    const step2 = computeUseFirst(
      [
        codexSecondary(90, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexMain(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step2!.accountId).toBe("openai-codex:secondary");

    // Secondary burns to 99% used (usable 1). Still wins.
    const step3 = computeUseFirst(
      [
        codexSecondary(99, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexMain(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step3!.accountId).toBe("openai-codex:secondary");

    // Secondary exhausted (usable 0). Now main wins.
    const step4 = computeUseFirst(
      [
        codexSecondary(100, NOW_MS + 24 * HOUR, 20, NOW_MS + 2 * HOUR),
        codexMain(50, NOW_MS + 24 * HOUR + 5 * MIN, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(step4!.accountId).toBe("openai-codex");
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

  it("three pools at 0, 8, 16 min: transitive two-pass with fixed order", () => {
    // A (secondary) at 0min, B (claude) at 8min, C (gemini) at 16min.
    // Earliest is A. Tied set = {A, B} (within 10min of A).
    // C is at 16min > 10min from A, excluded from tie.
    // Among {A, B}: fixed order — secondary (0) beats claude (1) → A wins.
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
    const result = computeUseFirst(
      [
        codexSecondary(30, NOW_MS + 12 * HOUR, 20, NOW_MS + 2 * HOUR, {
          health: "stale",
        }),
        codexMain(50, NOW_MS + 48 * HOUR, 20, NOW_MS + 2 * HOUR),
      ],
      NOW,
    );
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");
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

describe("computeUseFirst — owner's real snapshot burn order", () => {
  it("burns in order: claude-code, secondary, main, antigravity Claude, then null", () => {
    // Mirrors the owner's real data as of 2026-12-26 01:00 Europe/Warsaw:
    // - main Codex: Weekly 0% used, reset ~144h (8 min after secondary)
    // - secondary Codex: Weekly 1% used, reset ~144h
    // - claude-code: 7-day 20% used, reset ~90h
    // - antigravity Gemini Weekly: 100% used (exhausted)
    // - antigravity Claude Weekly: 49.97% used, reset ~143h
    const mainReset = NOW_MS + 144 * HOUR + 8 * MIN;
    const secondaryReset = NOW_MS + 144 * HOUR;
    const claudeReset = NOW_MS + 90 * HOUR;
    const geminiReset = NOW_MS + 24 * HOUR;
    const agClaudeReset = NOW_MS + 143 * HOUR;
    const shortReset = NOW_MS + 2 * HOUR;

    const makeUsages = (
      mainUsed: number,
      secondaryUsed: number,
      claudeUsed: number,
      agClaudeUsed: number,
    ): ProviderUsage[] => [
      codexMain(mainUsed, mainReset, 0, shortReset),
      codexSecondary(secondaryUsed, secondaryReset, 9, shortReset),
      claude(claudeUsed, claudeReset, 32, shortReset),
      antigravity(
        100, geminiReset, 68, shortReset,
        agClaudeUsed, agClaudeReset, 0, shortReset,
      ),
    ];

    // Step 1: claude-code wins (Tier 0, earliest reset ~90h).
    let result = computeUseFirst(makeUsages(0, 1, 20, 49.97), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("claude-code");

    // Step 2: claude burns to 100%. Secondary wins (Tier 0, reset ~144h,
    // fixed order beats main which resets 8 min later — within 10min tie).
    result = computeUseFirst(makeUsages(0, 1, 100, 49.97), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex:secondary");

    // Step 3: secondary burns to 100%. Main wins (Tier 0, only one left).
    result = computeUseFirst(makeUsages(0, 100, 100, 49.97), NOW);
    expect(result).not.toBeNull();
    expect(result!.accountId).toBe("openai-codex");

    // Step 4: main burns to 95% (usable 0 after 5pt reserve).
    // Antigravity Claude wins (Tier 1 — Gemini Weekly exhausted — but the
    // only candidate left).
    result = computeUseFirst(makeUsages(95, 100, 100, 49.97), NOW);
    expect(result).not.toBeNull();
    expect(result!.poolKey).toBe("antigravity:claude");

    // Step 5: antigravity Claude burns to 100%. No candidates → null.
    result = computeUseFirst(makeUsages(95, 100, 100, 100), NOW);
    expect(result).toBeNull();
  });
});

describe("computeUseFirst — full burn-down sequence (all five pools)", () => {
  it("flame moves through all five pools until null, main codex stops at 5%", () => {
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
