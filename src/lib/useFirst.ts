import type { LimitWindow, ProviderUsage } from "../types";
import { isClaudeWindowNotStarted } from "./claudeLive";
import { baseProviderId, CLAUDE_CODE_PROVIDER_ID } from "./providerIds";
import { isUsableQuotaWindow } from "./quotaWindow";
import { providerStatusPresentation } from "./v03Integration";

/**
 * "Use first": which subscription to burn down before its weekly reset.
 *
 * At most ONE account on the floating bar carries a small violet flame next
 * to its percentage, telling the owner which subscription to use up first
 * because quota is left. The rule is a pure function of the current snapshot
 * and an injected `now`; no state is persisted.
 *
 * Accounts considered (nothing else, ever):
 *   - openai-codex (main)      — pools "Weekly" + "5-hour", 5pt reserve
 *   - openai-codex:secondary   — pools "Weekly" + "5-hour", no reserve
 *   - claude-code              — pools "7-day" + "5-hour", no reserve
 *   - antigravity              — two independent pools:
 *                                  "Gemini Weekly" + "Gemini"
 *                                  "Claude Weekly" + "Claude"
 *
 * Reserve: 5 percentage points on the main openai-codex account only, in
 * both windows. All other accounts may go to 0.
 *   usable = 100 - usedPercent - reserve
 *
 * A pool is a CANDIDATE when usable weekly >= 1, its weekly reset is in the
 * future or there is no reset time, and its short window is available (an
 * exhausted 5-hour window pauses the pool; the flame hops on and returns
 * after the reset).
 *
 * Excluded entirely: monitoringPaused and health "unavailable". Everything
 * else — including health "error", health "cooldown", usage.error, and
 * stale readings, which can all carry retained last-good windows — stays in
 * the running as a fallback tier. Accounts without usable windows drop out
 * naturally (they cannot meet usable >= 1).
 *
 * Tiers (first difference decides):
 *   Tier 0 — fresh reading.
 *   Tier 1 — Antigravity's Claude pool when that account's "Gemini Weekly"
 *            has usable < 1 (the bar's number is Gemini Weekly, so the flame
 *            would sit beside 0%; other accounts go first).
 *   Tier 2 — stale reading (computeStaleFlag true), health "cooldown",
 *            health "error", or usage.error set. Retained last-good data is
 *            a fallback, not excluded: an unused account goes stale precisely
 *            because it has quota left.
 *
 * Within a tier: earliest weekly reset wins; no reset time sorts last.
 * Resets within 10 min of the earliest in that tier tie on a FIXED account
 * order (no usable comparison — a fixed order cannot flap):
 *   1. openai-codex:secondary
 *   2. claude-code
 *   3. antigravity Gemini
 *   4. antigravity Claude
 *   5. openai-codex main (LAST — the owner keeps a reserve on it, so the
 *      subaccount must burn first; the two GPT accounts really reset ~8
 *      minutes apart).
 * The same fixed order applies when no reset times exist. The two-pass
 * approach is transitive.
 *
 * Null only when no candidate exists.
 */

const MINUTE_MS = 60_000;

/** Reserve held back on the main Codex account, in both windows. */
export const USE_FIRST_CODEX_MAIN_RESERVE = 5;
/** Resets within this window of each other tie on reset time. */
export const USE_FIRST_TIE_TOLERANCE_MS = 10 * MINUTE_MS;
/** A pool is a candidate when usable weekly is at least this many points. */
export const USE_FIRST_MIN_USABLE_WEEKLY = 1;

/**
 * One pool that can win "use first": a weekly window paired with its
 * 5-hour (or family short-term) window on one account.
 */
type UseFirstPoolDef = {
  /** Stable key identifying the pool. */
  poolKey: string;
  /** The account id this pool belongs to. */
  accountId: string;
  /** Exact wire label of the weekly window. */
  weeklyLabel: string;
  /** Exact wire label of the short-term (5-hour / family) window. */
  shortLabel: string;
  /** Reserve in percentage points, subtracted in both windows. */
  reserve: number;
  /**
   * Fixed account order for tie-breaking (lower wins). The order is:
   * secondary, claude-code, antigravity Gemini, antigravity Claude,
   * openai-codex main LAST.
   */
  accountOrder: number;
  /** Family name for the detail-card line (Antigravity only). */
  familyName?: string;
};

/**
 * The five pools. The accountOrder values encode the fixed tie-break order:
 * secondary first, main Codex last.
 */
const POOLS: readonly UseFirstPoolDef[] = [
  {
    poolKey: "openai-codex:secondary",
    accountId: "openai-codex:secondary",
    weeklyLabel: "Weekly",
    shortLabel: "5-hour",
    reserve: 0,
    accountOrder: 0,
  },
  {
    poolKey: "claude-code:main",
    accountId: "claude-code",
    weeklyLabel: "7-day",
    shortLabel: "5-hour",
    reserve: 0,
    accountOrder: 1,
  },
  {
    poolKey: "antigravity:gemini",
    accountId: "antigravity",
    weeklyLabel: "Gemini Weekly",
    shortLabel: "Gemini",
    reserve: 0,
    accountOrder: 2,
    familyName: "Gemini",
  },
  {
    poolKey: "antigravity:claude",
    accountId: "antigravity",
    weeklyLabel: "Claude Weekly",
    shortLabel: "Claude",
    reserve: 0,
    accountOrder: 3,
    familyName: "Claude",
  },
  {
    poolKey: "openai-codex:main",
    accountId: "openai-codex",
    weeklyLabel: "Weekly",
    shortLabel: "5-hour",
    reserve: USE_FIRST_CODEX_MAIN_RESERVE,
    accountOrder: 4,
  },
];

/** The result of the use-first computation. */
export type UseFirstResult = {
  /** The account id that won (e.g. "openai-codex", "antigravity"). */
  accountId: string;
  /** The pool key that won (e.g. "antigravity:gemini"). */
  poolKey: string;
  /** Usable weekly percentage points (after reserve). */
  usableWeekly: number;
  /**
   * The weekly window's reset time (RFC-3339), or null when the reset is
   * absent or unparseable — so "before it resets" text never appears
   * without a real reset.
   */
  weeklyResetAt: string | null;
  /** Family name for Antigravity pools, undefined otherwise. */
  familyName?: string;
  /**
   * True only when the winner's reset is no later (10 min tolerance) than
   * that of every other pool with usable weekly >= 1 that isn't excluded,
   * including 5-hour-paused ones.
   */
  resetsSoonest: boolean;
};

// ---------- Freshness ----------

/**
 * The exact same `stale` flag the floating item computes in
 * `floatingQuotaItems`: for Claude it is `status.className === "stale"`
 * (which covers claudeLive "last-known" AND the no-live-block statusLine
 * fallback); for every other provider it is `isStaleSnapshot(usage) ||
 * status.className === "stale"`.
 */
function computeStaleFlag(usage: ProviderUsage, now: Date): boolean {
  const status = providerStatusPresentation(usage, now);
  const isClaude = baseProviderId(usage.id) === CLAUDE_CODE_PROVIDER_ID;
  if (isClaude) {
    return status.className === "stale";
  }
  return (
    usage.health === "stale" ||
    usage.dataFreshness === "stale" ||
    status.className === "stale"
  );
}

/**
 * Whether an account is excluded entirely. Only monitoring-paused and
 * health "unavailable" are excluded. Health "error", health "cooldown",
 * usage.error, and stale readings all carry retained last-good windows and
 * fall to Tier 2 instead of being excluded.
 */
function isAccountExcluded(usage: ProviderUsage): boolean {
  if (usage.monitoringPaused === true) return true;
  if (usage.health === "unavailable") return true;
  return false;
}

// ---------- Window helpers ----------

function findWindow(
  usage: ProviderUsage,
  label: string,
): LimitWindow | undefined {
  const normalized = label.trim().toLowerCase();
  return usage.limits.find(
    (limit) =>
      isUsableQuotaWindow(limit) &&
      limit.label.trim().toLowerCase() === normalized,
  );
}

function usablePercent(usedPercent: number, reserve: number): number {
  return 100 - usedPercent - reserve;
}

function parseReset(resetAt: string | undefined): number | null {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt);
  return Number.isFinite(ms) ? ms : null;
}

// ---------- The pure computation ----------

/**
 * Compute the "use first" winner from a snapshot and an injected `now`.
 * Returns null when no pool is a candidate (a normal state: show nothing).
 * The function is truly pure: no persisted state, no side effects.
 */
export function computeUseFirst(
  usages: readonly ProviderUsage[],
  now: Date,
): UseFirstResult | null {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return null;

  // Index usages by id for O(1) lookup.
  const byId = new Map<string, ProviderUsage>();
  for (const usage of usages) {
    if (!byId.has(usage.id)) byId.set(usage.id, usage);
  }

  type Candidate = {
    pool: UseFirstPoolDef;
    weeklyResetMs: number | null;
    usableWeekly: number;
    weeklyResetAt: string | null;
    tier: number;
  };
  const candidates: Candidate[] = [];

  // Also track every non-excluded pool with usable >= 1 (regardless of
  // short-window availability) for the resetsSoonest computation.
  const allUsableResets: number[] = [];

  // First pass: find the Antigravity Gemini Weekly usable value for the
  // Tier 1 demotion check on the Claude pool.
  let antigravityGeminiWeeklyUsable: number | null = null;
  const antigravityUsage = byId.get("antigravity");
  if (antigravityUsage && !isAccountExcluded(antigravityUsage)) {
    const geminiWeekly = findWindow(antigravityUsage, "Gemini Weekly");
    if (geminiWeekly && Number.isFinite(geminiWeekly.usedPercent)) {
      antigravityGeminiWeeklyUsable = usablePercent(geminiWeekly.usedPercent, 0);
    }
  }

  for (const pool of POOLS) {
    const usage = byId.get(pool.accountId);
    if (!usage) continue;
    if (isAccountExcluded(usage)) continue;

    const weekly = findWindow(usage, pool.weeklyLabel);
    if (!weekly) continue;
    if (!Number.isFinite(weekly.usedPercent)) continue;

    const usableWeekly = usablePercent(weekly.usedPercent, pool.reserve);
    if (!Number.isFinite(usableWeekly)) continue;

    const weeklyResetMs = parseReset(weekly.resetAt);
    // Weekly reset already in the past: excluded.
    if (weeklyResetMs !== null && weeklyResetMs <= nowMs) continue;

    // Track for resetsSoonest: every non-excluded pool with usable >= 1
    // that has a reset time.
    if (usableWeekly >= USE_FIRST_MIN_USABLE_WEEKLY && weeklyResetMs !== null) {
      allUsableResets.push(weeklyResetMs);
    }

    // Candidate requires usable weekly >= 1.
    if (usableWeekly < USE_FIRST_MIN_USABLE_WEEKLY) continue;

    // Availability: the short-term window must not be exhausted. It is
    // available when usable >= 1, or absent, or not started, or its reset
    // has already passed.
    const short = findWindow(usage, pool.shortLabel);
    let available = true;
    if (short) {
      if (!Number.isFinite(short.usedPercent)) {
        available = false;
      } else if (
        baseProviderId(usage.id) === CLAUDE_CODE_PROVIDER_ID &&
        isClaudeWindowNotStarted(short)
      ) {
        // A not-started Claude 5-hour window is absent for this purpose.
        available = true;
      } else {
        const usableShort = usablePercent(short.usedPercent, pool.reserve);
        if (!Number.isFinite(usableShort)) {
          available = false;
        } else if (usableShort >= USE_FIRST_MIN_USABLE_WEEKLY) {
          available = true;
        } else {
          // Usable < 1: check whether the reset has already passed.
          const shortResetMs = parseReset(short.resetAt);
          if (shortResetMs === null) {
            // No reset time: treat as exhausted (pauses the pool).
            available = false;
          } else if (shortResetMs <= nowMs) {
            // Reset passed: the window is about to roll over, so the pool
            // is available again.
            available = true;
          } else {
            // Exhausted and reset still in the future: paused.
            available = false;
          }
        }
      }
    }
    // Absent short window: available.

    if (!available) continue;

    // Assign tier. Tier 2 covers stale readings, cooldown, error health,
    // and usage.error — all of which can carry retained last-good windows.
    let tier = 0;
    if (
      computeStaleFlag(usage, now) ||
      usage.health === "cooldown" ||
      usage.health === "error" ||
      usage.error
    ) {
      tier = 2;
    } else if (
      pool.poolKey === "antigravity:claude" &&
      antigravityGeminiWeeklyUsable !== null &&
      antigravityGeminiWeeklyUsable < USE_FIRST_MIN_USABLE_WEEKLY
    ) {
      tier = 1;
    }

    candidates.push({
      pool,
      weeklyResetMs,
      usableWeekly,
      // weeklyResetAt is null whenever the reset is absent or unparseable,
      // so "before it resets" text never appears without a real reset.
      weeklyResetAt: weeklyResetMs !== null ? weekly.resetAt! : null,
      tier,
    });
  }

  if (candidates.length === 0) return null;

  // Winner selection, two-pass and transitive:
  // Pass 1: lowest tier wins.
  const minTier = Math.min(...candidates.map((c) => c.tier));
  const tierCandidates = candidates.filter((c) => c.tier === minTier);

  // Pass 2: earliest weekly reset within the tier; no reset time sorts last.
  const withReset = tierCandidates.filter((c) => c.weeklyResetMs !== null);
  const withoutReset = tierCandidates.filter((c) => c.weeklyResetMs === null);

  let winner: Candidate;
  if (withReset.length > 0) {
    const earliestResetMs = Math.min(...withReset.map((c) => c.weeklyResetMs!));
    const tied = withReset.filter(
      (c) => c.weeklyResetMs! - earliestResetMs <= USE_FIRST_TIE_TOLERANCE_MS,
    );
    // Pass 3: among tied, FIXED account order only (no usable comparison —
    // a fixed order cannot flap).
    tied.sort((a, b) => a.pool.accountOrder - b.pool.accountOrder);
    winner = tied[0];
  } else {
    // All candidates in the tier have no reset time: fixed account order.
    withoutReset.sort((a, b) => a.pool.accountOrder - b.pool.accountOrder);
    winner = withoutReset[0];
  }

  // resetsSoonest: the winner's reset is no later (10 min tolerance) than
  // every other non-excluded pool with usable >= 1 that has a reset time.
  let resetsSoonest = false;
  if (winner.weeklyResetMs !== null && allUsableResets.length > 0) {
    const earliestAnyReset = Math.min(...allUsableResets);
    resetsSoonest =
      winner.weeklyResetMs - earliestAnyReset <= USE_FIRST_TIE_TOLERANCE_MS;
  }

  return {
    accountId: winner.pool.accountId,
    poolKey: winner.pool.poolKey,
    usableWeekly: winner.usableWeekly,
    weeklyResetAt: winner.weeklyResetAt,
    ...(winner.pool.familyName ? { familyName: winner.pool.familyName } : {}),
    resetsSoonest,
  };
}

/**
 * Whether two use-first results name the same winner. Used by the hook to
 * avoid re-rendering when the winner is unchanged.
 */
export function useFirstEqual(
  a: UseFirstResult | null,
  b: UseFirstResult | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.accountId === b.accountId &&
    a.poolKey === b.poolKey &&
    a.weeklyResetAt === b.weeklyResetAt &&
    a.resetsSoonest === b.resetsSoonest &&
    Math.round(a.usableWeekly) === Math.round(b.usableWeekly)
  );
}
