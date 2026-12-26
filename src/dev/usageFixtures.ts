import type {
  ApiWallet,
  ClaudeLiveUsage,
  LimitWindow,
  ProviderUsage,
} from "../types";
import {
  QUOTA_PERSPECTIVES,
  THEMES,
  SETTINGS_STORAGE_KEY,
  loadSettings,
  type QuotaPerspective,
  type Theme,
} from "../lib/settings";
import type {
  UsageAnalytics,
  UsageAnalyticsQuery,
  UsageHeatmapDay,
  UsageSummary,
  UsageTrendPoint,
  UsageTrendSeries,
} from "../lib/usageAnalytics";
import type {
  UsageDailyDay,
  UsageIntelligence,
  UsageIntelligenceQuery,
  UsageIntelligenceRange,
  UsageIntelligenceLoader,
  UsageModelBreakdown,
  UsageProviderBreakdown,
  UsageSourceDiagnostics,
  UsageTokenSums,
} from "../lib/usageIntelligence";

/**
 * DEV-ONLY visual-acceptance fixtures for the Usage view (`npm run dev` +
 * `?fixture=…`). Production builds drop this module: the only call sites are
 * guarded by `import.meta.env.DEV`, so the bundler never ships it.
 *
 * Fixtures hand-author backend-shaped `UsageAnalytics` payloads for the
 * accepted visual states (normal 24h, 7d lower-bound, reset boundary, gaps,
 * empty) — they are presentation inputs, not a second analytics engine, and
 * the product code path is identical to production (same components, same
 * loader contract).
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export type DevFixture = {
  disabledProviderIds?: string[];
  name: string;
  usages: ProviderUsage[];
  /** Prepaid balances for the floating API Wallets slot (dev only). */
  wallets?: ApiWallet[];
  loader: (query: UsageAnalyticsQuery) => Promise<UsageAnalytics>;
  /** v0.9 Usage-first overview: force the opt-in state for a screenshot. */
  usageIntelligenceEnabled?: boolean;
  /** v0.9 Usage-first overview: hand-authored intelligence payloads. */
  intelligenceLoader?: UsageIntelligenceLoader;
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Local-calendar "YYYY-MM-DD" for a timestamp. */
function dayKey(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function point(
  atMs: number,
  usedPercent: number,
  cycleId: string,
  options: Partial<Pick<UsageTrendPoint, "resetBoundary" | "cycleStart" | "resolution">> = {},
): UsageTrendPoint {
  return {
    observedAt: iso(atMs),
    usedPercent,
    cycleId,
    cycleStart: options.cycleStart ?? false,
    resetBoundary: options.resetBoundary ?? false,
    resolution: options.resolution ?? "detailed",
  };
}

/** Peak per local day over the given series — fixture-side generation only. */
function heatmapFrom(
  seriesList: UsageTrendSeries[],
  rangeStartMs: number,
  rangeEndMs: number,
  exactness: "exact" | "lowerBound",
): UsageHeatmapDay[] {
  const days: UsageHeatmapDay[] = [];
  const cursor = new Date(rangeStartMs);
  cursor.setHours(0, 0, 0, 0);
  const end = new Date(rangeEndMs);
  end.setHours(0, 0, 0, 0);
  for (let day = cursor; day <= end; day.setDate(day.getDate() + 1)) {
    const key = dayKey(day.getTime());
    const nextDayStart = day.getTime() + 24 * HOUR;
    let best: { used: number; at: string; series: UsageTrendSeries } | undefined;
    for (const series of seriesList) {
      for (const candidate of series.points) {
        const at = Date.parse(candidate.observedAt);
        if (at < day.getTime() || at >= nextDayStart) continue;
        if (!best || candidate.usedPercent > best.used) {
          best = { used: candidate.usedPercent, at: candidate.observedAt, series };
        }
      }
    }
    days.push(
      best
        ? {
            date: key,
            observed: true,
            peakUsedPercent: best.used,
            peakObservedAt: best.at,
            providerId: best.series.providerId,
            account: best.series.account,
            windowLabel: best.series.windowLabel,
            band: best.used <= 25 ? 1 : best.used <= 50 ? 2 : best.used <= 75 ? 3 : 4,
            peakExactness: exactness,
          }
        : { date: key, observed: false },
    );
  }
  return days;
}

/** Adjacent-pair spans over the per-series gap threshold. */
function gapsFor(
  points: UsageTrendPoint[],
  gapThresholdMs: number,
): Array<{ from: string; to: string; durationMs: number; kind: "notObserved" }> {
  const gaps = [];
  for (let index = 1; index < points.length; index += 1) {
    const from = Date.parse(points[index - 1].observedAt);
    const to = Date.parse(points[index].observedAt);
    if (
      points[index - 1].cycleId === points[index].cycleId &&
      to - from > gapThresholdMs
    ) {
      gaps.push({ from: iso(from), to: iso(to), durationMs: to - from, kind: "notObserved" as const });
    }
  }
  return gaps;
}

function series(
  providerId: string,
  windowLabel: string,
  account: string | undefined,
  points: UsageTrendPoint[],
  rangeStartMs: number,
  rangeEndMs: number,
  gapThresholdMs = 45 * MINUTE,
): UsageTrendSeries {
  const comparable = points.reduce((total, point, index) => {
    if (index === 0) return total;
    const previous = points[index - 1];
    const duration = Date.parse(point.observedAt) - Date.parse(previous.observedAt);
    return previous.cycleId === point.cycleId && duration > 0 && duration <= gapThresholdMs
      ? total + duration
      : total;
  }, 0);
  return {
    providerId,
    ...(account ? { account } : {}),
    windowLabel,
    points,
    coverage: {
      firstObservedAt: points[0]?.observedAt,
      lastObservedAt: points[points.length - 1]?.observedAt,
      gapThresholdMs,
      comparableSpanMs: comparable,
      comparableSpanRatio: comparable / Math.max(1, rangeEndMs - rangeStartMs),
      gaps: gapsFor(points, gapThresholdMs),
    },
  };
}

/** Piecewise-linear ≥T time between adjacent same-cycle points (fixture-side). */
function nearLimitEstimate(
  seriesList: UsageTrendSeries[],
  thresholds: ReadonlyArray<80 | 95>,
): UsageSummary["timeNearLimit"] {
  let comparableSpanMs = 0;
  const totals = new Map<80 | 95, number>(thresholds.map((t) => [t, 0]));
  for (const list of seriesList) {
    for (let index = 1; index < list.points.length; index += 1) {
      const from = list.points[index - 1];
      const to = list.points[index];
      const duration = Date.parse(to.observedAt) - Date.parse(from.observedAt);
      if (
        from.cycleId !== to.cycleId ||
        duration <= 0 ||
        duration > list.coverage.gapThresholdMs
      ) {
        continue;
      }
      comparableSpanMs += duration;
      for (const threshold of thresholds) {
        const above = (value: number) => (value >= threshold ? 1 : 0);
        const both = above(from.usedPercent) + above(to.usedPercent);
        let durationAbove: number;
        if (both === 2) durationAbove = duration;
        else if (both === 0) durationAbove = 0;
        else {
          const other = from.usedPercent >= threshold ? to : from;
          const crossing = from.usedPercent >= threshold ? from : to;
          const fraction =
            Math.abs(crossing.usedPercent - threshold) /
            Math.max(0.001, Math.abs(crossing.usedPercent - other.usedPercent));
          durationAbove = duration * Math.min(1, Math.max(0, fraction));
        }
        totals.set(threshold, (totals.get(threshold) ?? 0) + durationAbove);
      }
    }
  }
  if (comparableSpanMs === 0) return undefined;
  return {
    estimated: true,
    method: "piecewiseLinearBetweenAdjacentSameCycleObservations",
    intervalPolicy: "onlyIntervalsAtOrBelowPerSeriesGapThreshold",
    comparableSpanMs,
    comparableSpanRatio: 1,
    estimates: thresholds.map((threshold) => {
      const estimatedDurationMs = Math.round(totals.get(threshold) ?? 0);
      return {
        thresholdPercent: threshold,
        estimatedDurationMs,
        estimatedShare: estimatedDurationMs / comparableSpanMs,
      };
    }),
  };
}

function summary(
  seriesList: UsageTrendSeries[],
  heatmap: UsageHeatmapDay[],
  exactness: "exact" | "lowerBound",
): UsageSummary {
  let peak: { used: number; at: string; series: UsageTrendSeries } | undefined;
  let resets = 0;
  for (const list of seriesList) {
    for (const candidate of list.points) {
      if (
        !peak ||
        candidate.usedPercent > peak.used ||
        (candidate.usedPercent === peak.used &&
          Date.parse(candidate.observedAt) < Date.parse(peak.at))
      ) {
        peak = { used: candidate.usedPercent, at: candidate.observedAt, series: list };
      }
      if (candidate.resetBoundary) resets += 1;
    }
  }
  const observedPeak = peak
    ? {
        usedPercent: peak.used,
        providerId: peak.series.providerId,
        ...(peak.series.account ? { account: peak.series.account } : {}),
        windowLabel: peak.series.windowLabel,
        observedAt: peak.at,
        exactness,
      }
    : undefined;
  return {
    peakObservedUsage: observedPeak,
    mostConstrainedWindow: observedPeak,
    observedResetCycles: {
      count: resets,
      exactness: "lowerBound",
      detection: "historyResetBoundaryTransitions",
    },
    observedDays: {
      count: heatmap.filter((day) => day.observed).length,
      timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
    },
    timeNearLimit: nearLimitEstimate(seriesList, [80, 95]),
  };
}

function analytics(
  range: "24h" | "7d",
  rangeStartMs: number,
  rangeEndMs: number,
  seriesList: UsageTrendSeries[],
  exactness: "exact" | "lowerBound",
): UsageAnalytics {
  const heatmap = heatmapFrom(seriesList, rangeStartMs, rangeEndMs, exactness);
  return {
    schemaVersion: 1,
    range,
    rangeStart: iso(rangeStartMs),
    rangeEnd: iso(rangeEndMs),
    generatedAt: iso(rangeEndMs),
    timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
    summary: summary(seriesList, heatmap, exactness),
    heatmap,
    trends: seriesList,
    gapSemantics: "notObservedNeverZeroFilled",
    availabilityInference: "none",
  };
}

function usage(
  id: string,
  name: string,
  limits: Array<{ label: string; usedPercent: number; resetAt?: string }>,
  account?: { label: string },
): ProviderUsage {
  return {
    id,
    name,
    status: "ok",
    health: "live",
    checkedAt: iso(Date.now()),
    limits,
    ...(account ? { account: { label: account.label, note: "Primary workspace" } } : {}),
  };
}

/** A floating-bar fixture entry: the same shape, with the extra fields the
 * bar reads (an account alias, a paused flag, a degraded health). */
function barUsage(
  id: string,
  name: string,
  limits: Array<{ label: string; usedPercent: number; resetAt?: string }>,
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return { ...usage(id, name, limits), ...extra };
}

/** One prepaid wallet for the shared API Wallets slot. */
function wallet(
  id: string,
  name: string,
  currency: string,
  amount: number,
): ApiWallet {
  return {
    id,
    name,
    health: "live",
    checkedAt: iso(Date.now()),
    balances: [{ currency, amount }],
  };
}



/** Rises to the day's peak, one cycle, ending "now". */
function rising(
  startMs: number,
  endMs: number,
  stepMs: number,
  from: number,
  to: number,
  cycleId: string,
): UsageTrendPoint[] {
  const points: UsageTrendPoint[] = [];
  for (let at = startMs, index = 0; at <= endMs; at += stepMs, index += 1) {
    points.push(
      point(
        at,
        Math.round(from + ((to - from) * index) / ((endMs - startMs) / stepMs)),
        cycleId,
        index === 0 ? { cycleStart: true } : {},
      ),
    );
  }
  return points;
}

function buildFixtures(): Record<string, DevFixture> {
  const now = Date.now();

  // A — normal 24h: two Codex windows, a Grok reset overnight, flat Z.ai.
  // Series gap thresholds sit above the authoring step sizes so intended
  // observations connect (only the Grok cycle change breaks the line).
  const a24Start = now - 24 * HOUR;
  const a24 = analytics(
    "24h",
    a24Start,
    now,
    [
      series("openai-codex", "Weekly credits", undefined, rising(a24Start + HOUR, now - 10 * MINUTE, 2 * HOUR, 38, 84, "codex-weekly"), a24Start, now, 2.5 * HOUR),
      series("openai-codex", "5-hour window", undefined, rising(now - 5 * HOUR, now - 15 * MINUTE, 45 * MINUTE, 20, 62, "codex-5h"), a24Start, now),
      series("grok", "Weekly", undefined, [
        point(now - 20 * HOUR, 34, "grok-w0", { cycleStart: true }),
        point(now - 18 * HOUR, 51, "grok-w0"),
        point(now - 16 * HOUR, 66, "grok-w0"),
        // Reset: usage drops 66 → 4 with a moved resetAt — the boundary opens
        // the new cycle and the line breaks here.
        point(now - 12 * HOUR, 4, "grok-w1", { cycleStart: true, resetBoundary: true }),
        point(now - 8 * HOUR, 9, "grok-w1"),
        point(now - 4 * HOUR, 13, "grok-w1"),
      ], a24Start, now, 4.5 * HOUR),
      series("zai", "30-day credits", "key:3456", rising(a24Start + HOUR, now - 20 * MINUTE, 6 * HOUR, 40, 44, "zai-30d"), a24Start, now, 6.5 * HOUR),
    ],
    "exact",
  );

  // B — 7d compacted/lower-bound: half-day steps, lower-bound peaks, one
  // unobserved day.
  const b7Start = now - 7 * 24 * HOUR;
  const b7Points = [] as UsageTrendPoint[];
  for (let at = b7Start + 6 * HOUR, index = 0; at <= now; at += 12 * HOUR, index += 1) {
    if (index === 4) continue; // one whole unobserved day mid-range
    b7Points.push(
      point(at, [22, 41, 58, 73, 0, 67, 88, 91, 74][index] ?? 30, "codex-weekly-7d", {
        resolution: "compacted",
        cycleStart: index === 0,
        resetBoundary: index === 5,
      }),
    );
  }
  const b7 = analytics(
    "7d",
    b7Start,
    now,
    [
      series("openai-codex", "Weekly credits", undefined, b7Points, b7Start, now, 13 * HOUR),
      series("grok", "Weekly", undefined, b7Points.map((p) => ({
        ...p,
        usedPercent: Math.max(0, p.usedPercent - 17),
        cycleId: `${p.cycleId}-grok`,
      })), b7Start, now, 13 * HOUR),
    ],
    "lowerBound",
  );

  // C — reset boundary in focus: Codex weekly rolls over mid-range.
  const cStart = now - 24 * HOUR;
  const c = analytics(
    "24h",
    cStart,
    now,
    [
      series("openai-codex", "Weekly credits", undefined, [
        point(cStart + HOUR, 88, "cw-old", { cycleStart: true }),
        point(cStart + 4 * HOUR, 93, "cw-old"),
        point(cStart + 8 * HOUR, 97, "cw-old"),
        point(cStart + 12 * HOUR, 3, "cw-new", { cycleStart: true, resetBoundary: true }),
        point(cStart + 16 * HOUR, 11, "cw-new"),
        point(cStart + 20 * HOUR, 19, "cw-new"),
      ], cStart, now, 5 * HOUR),
    ],
    "exact",
  );

  // D — gaps: a 3.5h not-observed span mid-series plus unobserved heatmap days.
  const dStart = now - 24 * HOUR;
  const d = analytics(
    "24h",
    dStart,
    now,
    [
      series("openai-codex", "5-hour window", undefined, [
        point(dStart + 30 * MINUTE, 12, "d1", { cycleStart: true }),
        point(dStart + 75 * MINUTE, 21, "d1"),
        point(dStart + 2 * HOUR, 33, "d1"),
        // 3.5h of nothing — beyond the gap threshold, never zero-filled.
        point(dStart + 5.5 * HOUR, 47, "d1"),
        point(dStart + 7 * HOUR, 58, "d1"),
        point(dStart + 9 * HOUR, 64, "d1"),
      ], dStart, now, 2.5 * HOUR),
    ],
    "exact",
  );

  // E — empty history.
  const eStart = now - 24 * HOUR;
  const e = analytics("24h", eStart, now, [], "exact");
  const e7 = analytics("7d", now - 7 * 24 * HOUR, now, [], "lowerBound");

  const codexUsage = usage("openai-codex", "OpenAI / Codex", [
    { label: "5-hour window", usedPercent: 62, resetAt: iso(now + 3 * HOUR) },
    { label: "Weekly credits", usedPercent: 84, resetAt: iso(now + 3 * 24 * HOUR) },
  ]);
  const usages: ProviderUsage[] = [
    codexUsage,
    usage("zai", "Z.ai", [{ label: "30-day credits", usedPercent: 44 }], {
      label: "key:3456",
    }),
    usage("grok", "Grok (xAI)", [{ label: "Weekly", usedPercent: 13, resetAt: iso(now + 4 * 24 * HOUR) }]),
  ];

  // Focused quota-perspective geometry: one ordinary window and one critical
  // window for deterministic provider-card and floating-bar screenshots.
  const quota20Usage = usage("openai-codex", "OpenAI / Codex", [
    { label: "Weekly credits", usedPercent: 20, resetAt: iso(now + 3 * 24 * HOUR) },
  ]);
  const quota95Usage = usage("openai-codex", "OpenAI / Codex", [
    { label: "Weekly credits", usedPercent: 95, resetAt: iso(now + 4 * 24 * HOUR) },
  ]);
  quota20Usage.planType = "team";
  quota20Usage.resetCredits = {
    bankedCredits: 3,
    currentlyApplicable: 0,
    checkedAt: iso(now),
    source: "codex-wham-usage",
  };
  quota95Usage.planType = "team";
  quota95Usage.resetCredits = {
    bankedCredits: 3,
    currentlyApplicable: 0,
    checkedAt: iso(now),
    source: "codex-wham-usage",
  };

  const byName: Record<string, { usages: ProviderUsage[]; byRange: Record<"24h" | "7d", UsageAnalytics> }> = {
    default: { usages, byRange: { "24h": a24, "7d": b7 } },
    "lower-bound": { usages, byRange: { "24h": a24, "7d": b7 } },
    "reset-boundary": {
      usages: [codexUsage],
      byRange: { "24h": c, "7d": c },
    },
    gaps: {
      usages: [codexUsage],
      byRange: { "24h": d, "7d": d },
    },
    empty: {
      usages,
      byRange: { "24h": e, "7d": e7 },
    },
    "quota-bars": {
      usages: [quota20Usage, quota95Usage],
      byRange: { "24h": e, "7d": e7 },
    },
    "quota-20": {
      usages: [quota20Usage],
      byRange: { "24h": e, "7d": e7 },
    },
    "quota-95": {
      usages: [quota95Usage],
      byRange: { "24h": e, "7d": e7 },
    },
  };


  // Floating-bar visual acceptance fixtures. The percentages mirror the
  // accepted "D — Complete Floating Island" frames, so a screenshot can be
  // compared with the design frame by frame.
  const floatingNow = Date.now();
  const floatingReset = iso(floatingNow + 3 * 24 * HOUR);
  const openRouter = wallet("openrouter", "OpenRouter", "USD", 12.48);
  const fiveProviders: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 56, resetAt: floatingReset },
    ]),
    barUsage("zai", "Z.ai", [
      { label: "Weekly", usedPercent: 58, resetAt: floatingReset },
    ]),
    barUsage("opencode-go", "OpenCode Go", [
      { label: "30-day", usedPercent: 0, resetAt: floatingReset },
    ]),
    barUsage("antigravity", "Google Antigravity", [
      { label: "Gemini Weekly", usedPercent: 69, resetAt: floatingReset },
    ]),
    barUsage("grok", "Grok (xAI)", [
      { label: "Weekly credits", usedPercent: 29, resetAt: floatingReset },
    ]),
  ];
  const twoAccounts: ProviderUsage[] = [
    barUsage(
      "openai-codex",
      "OpenAI / Codex",
      [{ label: "Weekly", usedPercent: 56, resetAt: floatingReset }],
      {
        accountAlias: "Personal",
        account: {
          label: "account ••3f9c21a4",
          note: "This account's own local Codex login.",
        },
      },
    ),
    barUsage(
      "openai-codex:secondary",
      "OpenAI / Codex",
      [{ label: "Weekly", usedPercent: 14, resetAt: floatingReset }],
      {
        accountAlias: "Work — WG",
        account: {
          label: "account ••7d10b6e8",
          note: "This account's own local Codex login.",
        },
      },
    ),
    barUsage("zai", "Z.ai", [
      { label: "Weekly", usedPercent: 58, resetAt: floatingReset },
    ]),
    barUsage("opencode-go", "OpenCode Go", [
      { label: "30-day", usedPercent: 0, resetAt: floatingReset },
    ]),
    barUsage("antigravity", "Google Antigravity", [
      { label: "Gemini Weekly", usedPercent: 69, resetAt: floatingReset },
    ]),
    barUsage("grok", "Grok (xAI)", [
      { label: "Weekly credits", usedPercent: 29, resetAt: floatingReset },
    ]),
  ];
  const accountStates: ProviderUsage[] = [
    barUsage(
      "openai-codex",
      "OpenAI / Codex",
      [{ label: "Weekly", usedPercent: 56, resetAt: floatingReset }],
      { health: "stale", status: "stale", dataFreshness: "stale" },
    ),
    barUsage("zai", "Z.ai", []),
    barUsage("opencode-go", "OpenCode Go", [], {
      health: "unavailable",
      status: "error",
      error: "Provider data unavailable",
    }),
    barUsage(
      "antigravity",
      "Google Antigravity",
      [{ label: "Gemini Weekly", usedPercent: 69, resetAt: floatingReset }],
      {
        health: "error",
        status: "error",
        error: "Session expired — sign in again to refresh quotas.",
        errorCategory: "auth_expired",
      },
    ),
    barUsage("grok", "Grok (xAI)", [
      { label: "Weekly credits", usedPercent: 29, resetAt: floatingReset },
    ]),
  ];
  // The same six-segment bar with the second account paused: the segment
  // stays, the reading is frozen, and the bar keeps its width.
  const pausedAccount: ProviderUsage[] = twoAccounts.map((entry) =>
    entry.id === "openai-codex:secondary"
      ? { ...entry, monitoringPaused: true }
      : entry,
  );
  // Settings › Providers & Wallets › Connections: one entry per connection
  // state, with the runtime's own failure categories. `?fixture=
  // settings-connections&view=settings`, then open Providers & Wallets.
  const connectionStates: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 31, resetAt: floatingReset },
    ]),
    barUsage(
      "openai-codex:secondary",
      "OpenAI / Codex",
      [{ label: "Weekly", usedPercent: 64, resetAt: floatingReset }],
      {
        accountAlias: "CoWork",
        health: "error",
        status: "error",
        checkedAt: iso(floatingNow - 4 * HOUR),
        error: "Refresh failed: sign-in expired",
        errorCategory: "auth_expired",
      },
    ),
    barUsage("zai", "Z.ai", [
      { label: "Weekly", usedPercent: 58, resetAt: floatingReset },
    ]),
    barUsage(
      "opencode-go",
      "OpenCode Go",
      [{ label: "30-day", usedPercent: 12, resetAt: floatingReset }],
      {
        health: "error",
        status: "error",
        checkedAt: iso(floatingNow - 35 * 60 * 1000),
        error: "Refresh failed: network",
        errorCategory: "network",
      },
    ),
    barUsage(
      "antigravity",
      "Google Antigravity",
      [{ label: "Gemini Weekly", usedPercent: 69, resetAt: floatingReset }],
      {
        dataFreshness: "stale",
        sourceUpdatedAt: iso(floatingNow - 9 * HOUR),
      },
    ),
    barUsage("grok", "Grok (xAI)", [], {
      health: "unavailable",
      status: "error",
      error: "Several xAI accounts",
      errorCategory: "credential_ambiguous",
    }),
    barUsage("mistral", "Mistral", [], {
      health: "unavailable",
      status: "error",
      error: "No Mistral key",
      errorCategory: "credential_missing",
    }),
    barUsage("claude-code", "Claude Code", [], {
      health: "unknown",
      status: "unknown",
    }),
  ];
  Object.assign(byName, {
    "floating-five-providers": {
      usages: fiveProviders,
      byRange: { "24h": e, "7d": e7 },
    },
    "floating-two-accounts": {
      usages: twoAccounts,
      byRange: { "24h": e, "7d": e7 },
    },
    "floating-account-states": {
      usages: accountStates,
      byRange: { "24h": e, "7d": e7 },
    },
    "floating-paused-account": {
      usages: pausedAccount,
      byRange: { "24h": e, "7d": e7 },
    },
    "floating-perplexity-positive": {
      usages: fiveProviders,
      byRange: { "24h": e, "7d": e7 },
    },
    "floating-perplexity-402": {
      usages: fiveProviders,
      byRange: { "24h": e, "7d": e7 },
    },
    "tools-off": {
      usages: connectionStates.filter(u => !u.id.startsWith("openai-codex")),
      byRange: { "24h": e, "7d": e7 },
    },
    "settings-connections": {
      usages: connectionStates,
      byRange: { "24h": e, "7d": e7 },
    },
  });
  Object.assign(byName, claudeLiveFixtures(floatingNow, floatingReset, e, e7));
  Object.assign(byName, useFirstFixtures(floatingNow, e, e7));

  const built: Record<string, DevFixture> = {};
  for (const [name, fixture] of Object.entries(byName)) {
    built[name] = {
      name,
      usages: fixture.usages,
      disabledProviderIds: name === "tools-off" ? fixture.usages.map(u => u.id)
        : name === "settings-connections" ? ["zai"] : undefined,
      wallets:
        name === "tools-off" || name === "floating-two-accounts" || name === "floating-paused-account"
          ? [openRouter]
          : name === "floating-perplexity-positive"
            ? [
                openRouter,
                wallet("deepseek", "DeepSeek", "CNY", 110),
                {
                  id: "perplexity",
                  name: "Perplexity",
                  health: "live",
                  checkedAt: iso(floatingNow - 2 * MINUTE),
                  balances: [],
                  available: true,
                  balanceStatus: "positive_balance",
                  identity: "key:a94c",
                },
              ]
            : name === "floating-perplexity-402"
              ? [
                  openRouter,
                  wallet("deepseek", "DeepSeek", "CNY", 110),
                  {
                    id: "perplexity",
                    name: "Perplexity",
                    health: "live",
                    checkedAt: iso(floatingNow - 1 * MINUTE),
                    balances: [],
                    available: false,
                    balanceStatus: "payment_required",
                    identity: "key:a94c",
                  },
                ]
              : undefined,
      loader: async (query: UsageAnalyticsQuery) => {
        const base = fixture.byRange[query.range ?? "24h"];
        if (!query.providerId && !query.windowLabel) return base;
        const filtered = base.trends.filter(
          (list) =>
            (!query.providerId || list.providerId === query.providerId) &&
            (!query.windowLabel || list.windowLabel === query.windowLabel),
        );
        const exactness = query.range === "7d" ? "lowerBound" : "exact";
        const startMs = Date.parse(base.rangeStart);
        const endMs = Date.parse(base.rangeEnd);
        return analytics(query.range ?? "24h", startMs, endMs, filtered, exactness);
      },
    };
  }

  Object.assign(built, intelligenceFixtures(now));
  return built;
}

/* ----------------------------------------------------------------- */
/* v0.9 Usage-first overview fixtures (Usage Intelligence payloads).  */
/* ----------------------------------------------------------------- */

function sums(
  events: number,
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  reasoning: number,
): UsageTokenSums {
  return {
    events,
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: input + cacheRead + cacheWrite + output + reasoning,
  };
}

function group(
  provider: string,
  models: UsageModelBreakdown[],
): UsageProviderBreakdown {
  const totals = models.reduce(
    (acc, model) => ({
      events: acc.events + model.events,
      inputTokens: acc.inputTokens + model.inputTokens,
      cacheReadTokens: acc.cacheReadTokens + model.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + model.cacheWriteTokens,
      outputTokens: acc.outputTokens + model.outputTokens,
      reasoningTokens: acc.reasoningTokens + model.reasoningTokens,
      totalTokens: acc.totalTokens + model.totalTokens,
    }),
    sums(0, 0, 0, 0, 0, 0),
  );
  return { provider, models, ...totals };
}

function intelligencePayload(
  range: UsageIntelligenceRange,
  rangeStartMs: number,
  rangeEndMs: number,
  groups: UsageProviderBreakdown[],
  options: {
    collectionStartedAt?: string;
    incompleteHistory?: boolean;
    sources?: UsageSourceDiagnostics[];
    daily?: UsageDailyDay[];
  } = {},
): UsageIntelligence {
  const totals = groups.reduce(
    (acc, g) => ({
      events: acc.events + g.events,
      inputTokens: acc.inputTokens + g.inputTokens,
      cacheReadTokens: acc.cacheReadTokens + g.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + g.cacheWriteTokens,
      outputTokens: acc.outputTokens + g.outputTokens,
      reasoningTokens: acc.reasoningTokens + g.reasoningTokens,
      totalTokens: acc.totalTokens + g.totalTokens,
    }),
    sums(0, 0, 0, 0, 0, 0),
  );
  return {
    schemaVersion: 1,
    range,
    rangeStart: iso(rangeStartMs),
    rangeEnd: iso(rangeEndMs),
    generatedAt: iso(rangeEndMs),
    enabled: true,
    eventsInRange: totals.events,
    groups,
    totals,
    ...(options.collectionStartedAt
      ? { collectionStartedAt: options.collectionStartedAt }
      : {}),
    incompleteHistory: options.incompleteHistory ?? false,
    sources: options.sources ?? [],
    daily: options.daily ?? [],
    semantics: "reportedTokenUsageCollectedLocally",
  };
}

function rangeSpan(now: number, range: UsageIntelligenceRange): [number, number] {
  if (range === "today") {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return [midnight.getTime(), now];
  }
  const days = range === "7d" ? 7 : 30;
  return [now - days * 24 * HOUR, now];
}

/**
 * Deterministic Daily activity projection for a fixture: one cell per local
 * calendar day touched by the range, a repeating token pattern that lands on
 * every intensity level, an observed-zero day, one missing mid-window day,
 * and before-collection days ahead of the anchor. Fixture-side generation
 * only — the production projection is the Rust store's.
 */
function dailyFixture(
  rangeStartMs: number,
  rangeEndMs: number,
  collectionStartedMs: number | undefined,
): UsageDailyDay[] {
  const pattern = [4_600_000, 1_150_000, 3_100_000, 0, 820_000, 2_400_000, 540_000];
  const startedDay = dayKey(collectionStartedMs ?? Number.NaN);
  const days: UsageDailyDay[] = [];
  const start = new Date(rangeStartMs);
  start.setHours(0, 0, 0, 0);
  const end = new Date(rangeEndMs);
  end.setHours(0, 0, 0, 0);
  const cursor = new Date(start);
  let index = 0;
  while (cursor.getTime() <= end.getTime()) {
    const date = dayKey(cursor.getTime());
    const beforeCollection =
      collectionStartedMs !== undefined && date < startedDay;
    // Before-collection days can hold no data at all; the missing mid-window
    // day stands in for a day with no recorded events.
    const missing = beforeCollection || index % 11 === 5;
    const tokens = missing ? undefined : pattern[index % pattern.length];
    days.push({
      date,
      observed: !missing,
      events: missing ? 0 : Math.max(1, Math.round((tokens ?? 0) / 120_000)),
      ...(tokens === undefined ? {} : { totalTokens: tokens }),
      beforeCollection,
    });
    cursor.setDate(cursor.getDate() + 1);
    index += 1;
  }
  return days;
}

/** Rich, partial, empty, and off states for the Usage-first overview. */
function intelligenceFixtures(now: number): Record<string, DevFixture> {
  const startedMs = now - 9 * 24 * HOUR;
  const started = iso(startedMs);
  const watermark = iso(now - 40 * MINUTE);

  const richGroups = [
    group("zai", [
      { model: "GLM-5.3", ...sums(96, 412_000, 3_150_000, 148_000, 530_000, 302_000) },
      { model: "GLM-5.3-Air", ...sums(41, 120_000, 640_000, 22_000, 141_000, 34_000) },
      { model: "GLM-4.6", ...sums(9, 21_000, 40_000, 4_000, 26_000, 6_000) },
    ]),
    group("openai-codex", [
      { model: "gpt-5.1-codex", ...sums(58, 980_000, 2_240_000, 96_000, 410_000, 0) },
      { model: "gpt-5.1", ...sums(17, 84_000, 130_000, 8_000, 52_000, 0) },
    ]),
  ];
  const healthySources: UsageSourceDiagnostics[] = [
    {
      source: "zcode",
      state: "ok",
      watermarkAt: watermark,
      baselinedAt: started,
      lastObservedAt: iso(now - 12 * MINUTE),
      lastScan: { accepted: 12, duplicates: 0, rejected: 0 },
    },
    {
      source: "codex",
      state: "collecting",
      watermarkAt: watermark,
      baselinedAt: started,
      lastObservedAt: iso(now - 3 * MINUTE),
      lastScan: { accepted: 7, duplicates: 1, rejected: 0 },
    },
    {
      source: "opencode",
      state: "ok",
      watermarkAt: watermark,
      baselinedAt: started,
      lastObservedAt: iso(now - 2 * HOUR),
      lastScan: { accepted: 5, duplicates: 0, rejected: 1, usageNotReported: 23 },
    },
  ];

  const partialGroups = [group("zai", richGroups[0].models.slice(0, 2))];
  const partialSources: UsageSourceDiagnostics[] = [
    healthySources[0],
    {
      source: "codex",
      state: "readFailure",
      watermarkAt: watermark,
      baselinedAt: started,
      lastObservedAt: iso(now - 26 * HOUR),
      detail: "history file locked by another process",
    },
    {
      source: "opencode",
      state: "sourceAbsent",
      watermarkAt: started,
      baselinedAt: started,
    },
  ];

  const byName: Record<
    string,
    {
      usageIntelligenceEnabled: boolean;
      payload: (range: UsageIntelligenceRange) => UsageIntelligence;
    }
  > = {
    "usage-first": {
      usageIntelligenceEnabled: true,
      payload: (range) => {
        const [start, end] = rangeSpan(now, range);
        return intelligencePayload(range, start, end, richGroups, {
          collectionStartedAt: started,
          incompleteHistory: range === "30d",
          sources: healthySources,
          daily: dailyFixture(start, end, startedMs),
        });
      },
    },
    "usage-first-partial": {
      usageIntelligenceEnabled: true,
      payload: (range) => {
        const [start, end] = rangeSpan(now, range);
        return intelligencePayload(range, start, end, partialGroups, {
          collectionStartedAt: started,
          incompleteHistory: true,
          sources: partialSources,
          daily: dailyFixture(start, end, startedMs),
        });
      },
    },
    "usage-first-empty": {
      usageIntelligenceEnabled: true,
      payload: (range) => {
        const [start, end] = rangeSpan(now, range);
        const emptyStartedMs = now - 3 * 24 * HOUR;
        return intelligencePayload(range, start, end, [], {
          collectionStartedAt: iso(emptyStartedMs),
          sources: healthySources,
          // No events anywhere: every cell stays unobserved, matching the
          // empty groups.
          daily: dailyFixture(start, end, emptyStartedMs).map((day) => ({
            ...day,
            observed: false,
            events: 0,
            totalTokens: undefined,
          })),
        });
      },
    },
    "usage-first-off": {
      usageIntelligenceEnabled: false,
      payload: (range) => {
        const [start, end] = rangeSpan(now, range);
        return intelligencePayload(range, start, end, []);
      },
    },
  };


  const built: Record<string, DevFixture> = {};
  for (const [name, fixture] of Object.entries(byName)) {
    built[name] = {
      name,
      usages: [],
      loader: async () =>
        analytics("24h", now - 24 * HOUR, now, [], "exact"),
      usageIntelligenceEnabled: fixture.usageIntelligenceEnabled,
      intelligenceLoader: async (query: UsageIntelligenceQuery) =>
        fixture.payload(query.range),
    };
  }
  return built;
}

/* ----------------------------------------------------------------- */
/* Claude Code live-quota fixtures (floating bar + dashboard).        */
/* ----------------------------------------------------------------- */

const MIN = 60 * 1000;

type ClaudeFixtureWindow = {
  usedPercent: number;
  /** How long ago this window was observed; absent leaves it undated. */
  observedAgoMs?: number;
};

/** The wire's `observedAt` for a dated fixture window. */
function observed(
  window: ClaudeFixtureWindow,
  now: number,
  legacy: boolean,
): { observedAt?: string } {
  return !legacy && window.observedAgoMs !== undefined
    ? { observedAt: iso(now - window.observedAgoMs) }
    : {};
}

/**
 * One Claude Code entry shaped like the live runtime's: both subscription
 * windows, each with its own observation time, plus the live block when the
 * runtime reports one. `legacy` is an older runtime instead: no observation
 * times, no live block, and the statusLine times the old presentation reads.
 */
function claudeLiveUsage(
  now: number,
  windows: {
    fiveHour?: ClaudeFixtureWindow;
    /** A 5-hour window at 0% with no reset time: no session has started. */
    fiveHourNotStarted?: boolean;
    weekly: ClaudeFixtureWindow;
  },
  live?: ClaudeLiveUsage,
  legacy = false,
): ProviderUsage {
  const limits: LimitWindow[] = [];
  if (windows.fiveHourNotStarted) {
    limits.push({ label: "5-hour", usedPercent: 0 });
  } else if (windows.fiveHour) {
    limits.push({
      label: "5-hour",
      usedPercent: windows.fiveHour.usedPercent,
      resetAt: iso(now + 161 * MIN),
      ...observed(windows.fiveHour, now, legacy),
    });
  }
  limits.push({
    label: "7-day",
    usedPercent: windows.weekly.usedPercent,
    resetAt: iso(now + 76 * HOUR),
    ...observed(windows.weekly, now, legacy),
  });
  return {
    id: "claude-code",
    name: "Claude Code",
    status: "ok",
    health: "live",
    checkedAt: iso(now),
    limits,
    ...(live ? { claudeLive: live } : {}),
    ...(legacy
      ? {
          claudeStatuslineTimes: {
            receiptAt: iso(now - 1 * MIN),
            fiveHourChangedAt: iso(now - 2 * MIN),
            sevenDayChangedAt: iso(now - 4 * HOUR),
          },
        }
      : {}),
  };
}

/**
 * The Claude Code live fixtures, one per state the live wire contract can
 * report. Each is the same five-segment bar — the tightest everyday layout,
 * with a neighbour on each side of the Claude segment — and Claude Code is
 * the most depleted provider in every one, so the dashboard opens on its
 * panel.
 *
 *   bar:       `?surface=floating&fixture=claude-live[&overlay=claude-code]`
 *   dashboard: `?fixture=claude-live`
 */
function claudeLiveFixtures(
  now: number,
  reset: string,
  empty24: UsageAnalytics,
  empty7: UsageAnalytics,
): Record<
  string,
  { usages: ProviderUsage[]; byRange: Record<"24h" | "7d", UsageAnalytics> }
> {
  const around = (claude: ProviderUsage): ProviderUsage[] => [
    usage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 21, resetAt: reset },
    ]),
    claude,
    usage("zai", "Z.ai", [{ label: "Weekly", usedPercent: 17, resetAt: reset }]),
    usage("opencode-go", "OpenCode Go", [
      { label: "30-day", usedPercent: 6, resetAt: reset },
    ]),
    usage("antigravity", "Google Antigravity", [
      { label: "Gemini Weekly", usedPercent: 12, resetAt: reset },
    ]),
  ];
  const entry = (claude: ProviderUsage) => ({
    usages: around(claude),
    byRange: { "24h": empty24, "7d": empty7 },
  });
  // A crowded bar: the same healthy Claude segment with two more providers
  // (seven segments in all: the compact density) or four more (nine: the
  // squeezed, stacked layout).
  const crowded = (claude: ProviderUsage, extraCount: 2 | 4) => {
    const extra = [
      usage("grok", "Grok (xAI)", [
        { label: "Weekly credits", usedPercent: 29, resetAt: reset },
      ]),
      usage("mistral", "Mistral", [
        { label: "Vibe Budget", usedPercent: 4, resetAt: reset },
      ]),
      usage("minimax-token-plan", "MiniMax Token Plan", [
        { label: "Weekly", usedPercent: 18, resetAt: reset },
      ]),
      usage("qwen-token-plan", "Qwen Token Plan", [
        { label: "Monthly", usedPercent: 15, resetAt: reset },
      ]),
      usage("opendesign", "OpenDesign", [
        { label: "7-day", usedPercent: 9, resetAt: reset },
      ]),
      usage("zai:backup", "Z.ai · backup", [
        { label: "Weekly", usedPercent: 33, resetAt: reset },
      ]),
    ].slice(0, extraCount);
    return { usages: [...around(claude), ...extra], byRange: { "24h": empty24, "7d": empty7 } };
  };
  const live = (
    state: ClaudeLiveUsage["state"],
    extra: Partial<ClaudeLiveUsage> = {},
  ): ClaudeLiveUsage => ({ state, source: "server", ...extra });
  const healthy = claudeLiveUsage(
    now,
    {
      fiveHour: { usedPercent: 23.5, observedAgoMs: 2 * MIN },
      weekly: { usedPercent: 41.2, observedAgoMs: 9 * MIN },
    },
    live("ok", {
      observedAt: iso(now - 2 * MIN),
      nextCheckAt: iso(now + 4 * MIN),
    }),
  );

  return {
    // Healthy: both windows dated, the next check scheduled. The windows
    // were observed 7 minutes apart, so each row states its own age.
    "claude-live": entry(healthy),
    // Healthy with both windows observed within a minute of each other:
    // the card and the dashboard drop the per-row ages and show one bottom
    // line ("Updated 2 min ago · next check in about 4 min") instead.
    "claude-synced": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 23.5, observedAgoMs: 2 * MIN },
          weekly: { usedPercent: 41.2, observedAgoMs: 2 * MIN },
        },
        live("ok", {
          observedAt: iso(now - 2 * MIN),
          nextCheckAt: iso(now + 4 * MIN),
        }),
      ),
    ),
    // A check is running right now: no schedule is stated while it runs.
    "claude-checking": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 31.2, observedAgoMs: 5 * MIN },
          weekly: { usedPercent: 44, observedAgoMs: 6 * MIN },
        },
        live("checking", { observedAt: iso(now - 5 * MIN) }),
      ),
    ),
    // Claude is limiting checks: the reading is retained and past its fresh
    // age, so the segment is marked Last known.
    "claude-backoff": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 58.4, observedAgoMs: 22 * MIN },
          weekly: { usedPercent: 71.5, observedAgoMs: 22 * MIN },
        },
        live("backoff", {
          observedAt: iso(now - 22 * MIN),
          nextCheckAt: iso(now + 12 * MIN),
        }),
      ),
    ),
    // The weekly window is nearly spent: it leads the segment like every
    // other provider's long-term window, whatever the 5-hour one reads.
    "claude-weekly": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 46, observedAgoMs: 1 * MIN },
          weekly: { usedPercent: 86.3, observedAgoMs: 3 * MIN },
        },
        live("ok", {
          observedAt: iso(now - 1 * MIN),
          nextCheckAt: iso(now + 2 * MIN),
        }),
      ),
    ),
    // No session is running: the 5-hour window has not started, so the card
    // says "Not started" for it instead of presenting 0% as a reading.
    "claude-not-started": entry(
      claudeLiveUsage(
        now,
        {
          fiveHourNotStarted: true,
          weekly: { usedPercent: 38, observedAgoMs: 4 * MIN },
        },
        live("ok", {
          observedAt: iso(now - 4 * MIN),
          nextCheckAt: iso(now + 3 * MIN),
        }),
      ),
    ),
    // Live checks cannot run; the last reading is retained and dated.
    "claude-unavailable": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 64, observedAgoMs: 40 * MIN },
          weekly: { usedPercent: 52.6, observedAgoMs: 40 * MIN },
        },
        live("unavailable", {
          source: "statusline",
          observedAt: iso(now - 40 * MIN),
        }),
      ),
    ),
    // An older runtime: no live block and no observation times, only the
    // statusLine times, so the statusLine presentation stays as it was.
    "claude-legacy": entry(
      claudeLiveUsage(
        now,
        { fiveHour: { usedPercent: 23.5 }, weekly: { usedPercent: 41.2 } },
        undefined,
        true,
      ),
    ),
    // Idle lane between its 30-minute checks: the reading is 20 minutes old
    // and the next check is scheduled in 10, and nothing is wrong. The
    // backend health for a reading this old is "stale" (15-minute cutoff),
    // which is what used to turn the segment amber; the shared helper keeps
    // it "Recent" with normal styling and the exact age text.
    "claude-idle-20min": entry({
      ...claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 23.5, observedAgoMs: 20 * MIN },
          weekly: { usedPercent: 41.2, observedAgoMs: 20 * MIN },
        },
        live("ok", {
          observedAt: iso(now - 20 * MIN),
          nextCheckAt: iso(now + 10 * MIN),
        }),
      ),
      health: "stale",
      status: "stale",
      dataFreshness: "stale",
    }),
    // A healthy active cycle whose previous check replayed the still-valid
    // cache: the reading is 7 minutes old and the next check is scheduled in
    // 5. Under the old six-minute live age this already read "Recent"; with
    // the eight-minute live age it stays "Live" through the whole cycle.
    "claude-7min": entry(
      claudeLiveUsage(
        now,
        {
          fiveHour: { usedPercent: 23.5, observedAgoMs: 7 * MIN },
          weekly: { usedPercent: 41.2, observedAgoMs: 7 * MIN },
        },
        live("ok", {
          observedAt: iso(now - 7 * MIN),
          nextCheckAt: iso(now + 5 * MIN),
        }),
      ),
    ),
    // The healthy segment on a crowded bar: seven segments (compact
    // density) and nine (the squeezed, stacked layout).
    "claude-live-seven": crowded(healthy, 2),
    "claude-live-nine": crowded(healthy, 4),
  };
}

/**
 * Dev-only "a real new value arrives" step for `?tick=<ms>`: the Claude
 * Code weekly reading — the window the bar shows — moves between two
 * fixture values, each stamped as a new observation, so a fresh reading
 * arriving can be watched in a browser. Fixture-side only — the runtime
 * delivers real snapshots.
 */
export function devTickClaude(
  usages: readonly ProviderUsage[],
  step: number,
): ProviderUsage[] {
  if (step === 0) return [...usages];
  const now = Date.now();
  return usages.map((entry) => {
    if (entry.id !== "claude-code") return entry;
    return {
      ...entry,
      limits: entry.limits.map((limit) =>
        limit.label === "7-day"
          ? {
              ...limit,
              usedPercent: limit.usedPercent + (step % 2 === 1 ? 6.4 : 0),
              observedAt: iso(now),
            }
          : limit,
      ),
      claudeLive: entry.claudeLive
        ? { ...entry.claudeLive, observedAt: iso(now) }
        : undefined,
    };
  });
}

let fixtures: Record<string, DevFixture> | null = null;

/** `?fixture=name` → fixture; anything else (or production) → null. */
export function readDevFixture(search: string): DevFixture | null {
  const name = new URLSearchParams(search).get("fixture");
  if (!name) return null;
  fixtures ??= buildFixtures();
  return fixtures[name] ?? null;
}

/* ----------------------------------------------------------------- */
/* Use-first flame fixtures (floating bar).                          */
/* ----------------------------------------------------------------- */

/**
 * The "use first" fixtures, one per state the rule can produce. Each is a
 * small bar focused on the accounts the rule considers.
 *
 *   bar: `?surface=floating&fixture=use-first[&overlay=<providerId>]`
 */
function useFirstFixtures(
  now: number,
  empty24: UsageAnalytics,
  empty7: UsageAnalytics,
): Record<
  string,
  { usages: ProviderUsage[]; byRange: Record<"24h" | "7d", UsageAnalytics> }
> {
  const entry = (usages: ProviderUsage[]) => ({
    usages,
    byRange: { "24h": empty24, "7d": empty7 },
  });
  const H = 60 * 60 * 1000;

  // A fresh claudeLive block so Claude entries show their intended state
  // (not stale). Without it, the statusLine fallback can mark them stale.
  const freshClaudeLive = (): ClaudeLiveUsage => ({
    state: "ok",
    source: "server",
    observedAt: iso(now - 2 * MINUTE),
    nextCheckAt: iso(now + 4 * MINUTE),
  });

  // use-first: the secondary Codex account wins — 48% left on its Weekly,
  // reset in 1d 4h (28h). The main account has more usable but a later
  // reset, so it loses on earliest-reset.
  const useFirst: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 70, resetAt: iso(now + 48 * H) },
      { label: "5-hour", usedPercent: 30, resetAt: iso(now + 3 * H) },
    ]),
    barUsage(
      "openai-codex:secondary",
      "OpenAI / Codex",
      [
        { label: "Weekly", usedPercent: 52, resetAt: iso(now + 28 * H) },
        { label: "5-hour", usedPercent: 20, resetAt: iso(now + 2 * H) },
      ],
      { accountAlias: "Work" },
    ),
    barUsage("claude-code", "Claude Code", [
      { label: "7-day", usedPercent: 80, resetAt: iso(now + 50 * H) },
      { label: "5-hour", usedPercent: 40, resetAt: iso(now + 4 * H) },
    ], { claudeLive: freshClaudeLive() }),
  ];

  // use-first-5h-out: the secondary's 5-hour is exhausted (100% used,
  // reset still in the future), which only pauses it. Claude wins instead.
  const useFirst5hOut: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 70, resetAt: iso(now + 48 * H) },
      { label: "5-hour", usedPercent: 30, resetAt: iso(now + 3 * H) },
    ]),
    barUsage(
      "openai-codex:secondary",
      "OpenAI / Codex",
      [
        { label: "Weekly", usedPercent: 52, resetAt: iso(now + 28 * H) },
        { label: "5-hour", usedPercent: 100, resetAt: iso(now + 2 * H) },
      ],
      { accountAlias: "Work" },
    ),
    barUsage("claude-code", "Claude Code", [
      { label: "7-day", usedPercent: 60, resetAt: iso(now + 30 * H) },
      { label: "5-hour", usedPercent: 40, resetAt: iso(now + 4 * H) },
    ], { claudeLive: freshClaudeLive() }),
  ];

  // use-first-reserve: the main Codex account is at 5% left after the 5pt
  // reserve (95% used → usable 0), so it is not suggested. Nothing else is
  // usable either (claude at 100%). No winner.
  const useFirstReserve: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 95, resetAt: iso(now + 24 * H) },
      { label: "5-hour", usedPercent: 50, resetAt: iso(now + 3 * H) },
    ]),
    barUsage("claude-code", "Claude Code", [
      { label: "7-day", usedPercent: 100, resetAt: iso(now + 96 * H) },
      { label: "5-hour", usedPercent: 40, resetAt: iso(now + 4 * H) },
    ], { claudeLive: freshClaudeLive() }),
  ];

  // use-first-none: every pool is exhausted (usable < 1). No winner.
  const useFirstNone: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 100, resetAt: iso(now + 96 * H) },
      { label: "5-hour", usedPercent: 30, resetAt: iso(now + 3 * H) },
    ]),
    barUsage("claude-code", "Claude Code", [
      { label: "7-day", usedPercent: 100, resetAt: iso(now + 120 * H) },
      { label: "5-hour", usedPercent: 20, resetAt: iso(now + 4 * H) },
    ], { claudeLive: freshClaudeLive() }),
  ];

  // use-first-hop: Antigravity is exhausted in both families (Gemini Weekly
  // and Claude Weekly both at 100%). Other accounts at 40% used (60% left)
  // with resets in 4-6 days. The flame must hop to another account — the
  // main Codex account wins on earliest reset (96h).
  const useFirstHop: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 40, resetAt: iso(now + 96 * H) },
      { label: "5-hour", usedPercent: 30, resetAt: iso(now + 3 * H) },
    ]),
    barUsage(
      "openai-codex:secondary",
      "OpenAI / Codex",
      [
        { label: "Weekly", usedPercent: 40, resetAt: iso(now + 120 * H) },
        { label: "5-hour", usedPercent: 20, resetAt: iso(now + 2 * H) },
      ],
      { accountAlias: "Work" },
    ),
    barUsage("claude-code", "Claude Code", [
      { label: "7-day", usedPercent: 40, resetAt: iso(now + 144 * H) },
      { label: "5-hour", usedPercent: 40, resetAt: iso(now + 4 * H) },
    ], { claudeLive: freshClaudeLive() }),
    barUsage("antigravity", "Google Antigravity", [
      { label: "Gemini Weekly", usedPercent: 100, resetAt: iso(now + 24 * H) },
      { label: "Gemini", usedPercent: 100, resetAt: iso(now + 3 * H) },
      { label: "Claude Weekly", usedPercent: 100, resetAt: iso(now + 48 * H) },
      { label: "Claude", usedPercent: 100, resetAt: iso(now + 5 * H) },
    ]),
  ];

  // use-first-antigravity: Antigravity's Gemini pool wins — Gemini Weekly
  // at 50% used (50% left), reset in 24h. The Claude family resets later.
  const useFirstAntigravity: ProviderUsage[] = [
    barUsage("openai-codex", "OpenAI / Codex", [
      { label: "Weekly", usedPercent: 80, resetAt: iso(now + 48 * H) },
      { label: "5-hour", usedPercent: 30, resetAt: iso(now + 3 * H) },
    ]),
    barUsage("antigravity", "Google Antigravity", [
      { label: "Gemini Weekly", usedPercent: 50, resetAt: iso(now + 24 * H) },
      { label: "Gemini", usedPercent: 30, resetAt: iso(now + 3 * H) },
      { label: "Claude Weekly", usedPercent: 60, resetAt: iso(now + 48 * H) },
      { label: "Claude", usedPercent: 20, resetAt: iso(now + 5 * H) },
    ]),
  ];

  // use-first-nine: nine providers on the bar (the squeezed layout), with
  // the secondary Codex account as the winner.
  const useFirstNine: ProviderUsage[] = [
    ...useFirst,
    barUsage("zai", "Z.ai", [
      { label: "Weekly", usedPercent: 58, resetAt: iso(now + 72 * H) },
    ]),
    barUsage("opencode-go", "OpenCode Go", [
      { label: "30-day", usedPercent: 6, resetAt: iso(now + 720 * H) },
    ]),
    barUsage("grok", "Grok (xAI)", [
      { label: "Weekly credits", usedPercent: 29, resetAt: iso(now + 96 * H) },
    ]),
    barUsage("mistral", "Mistral", [
      { label: "Vibe Budget", usedPercent: 4, resetAt: iso(now + 720 * H) },
    ]),
    barUsage("minimax-token-plan", "MiniMax Token Plan", [
      { label: "Weekly", usedPercent: 18, resetAt: iso(now + 96 * H) },
    ]),
    barUsage("qwen-token-plan", "Qwen Token Plan", [
      { label: "Monthly", usedPercent: 15, resetAt: iso(now + 720 * H) },
    ]),
  ];

  return {
    "use-first": entry(useFirst),
    "use-first-5h-out": entry(useFirst5hOut),
    "use-first-reserve": entry(useFirstReserve),
    "use-first-none": entry(useFirstNone),
    "use-first-antigravity": entry(useFirstAntigravity),
    "use-first-nine": entry(useFirstNine),
    "use-first-hop": entry(useFirstHop),
  };
}

/**
 * `?theme=glass|graphite|oled` and `?perspective=used|remaining` persist the
 * corresponding settings before the app mounts so visual acceptance can
 * screenshot each state without UI clicks. Runs in dev only; unknown values
 * are ignored (settings validation agrees).
 */
export function applyDevFixtureTheme(search: string): void {
  const params = new URLSearchParams(search);
  const theme = params.get("theme") as Theme | null;
  const perspective = params.get("perspective") as QuotaPerspective | null;
  const hasTheme = theme !== null && (THEMES as readonly string[]).includes(theme);
  const hasPerspective =
    perspective !== null &&
    (QUOTA_PERSPECTIVES as readonly string[]).includes(perspective);
  if (!hasTheme && !hasPerspective) return;
  const settings = loadSettings();
  try {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...settings,
        ...(hasTheme ? { theme } : {}),
        ...(hasPerspective ? { quotaPerspective: perspective } : {}),
      }),
    );
  } catch {
    // Storage unavailable (private mode) — the default theme renders.
  }
}
