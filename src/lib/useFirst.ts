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
 * because quota is left and its weekly reset is near. The rule is a pure
 * function of the current snapshot and an injected `now`; the only persisted
 * state is the sticky-eligibility memory (pool key + weekly reset time) in
 * localStorage, with an in-memory fallback when storage is unavailable.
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
 * A pool QUALIFIES when its weekly reset is in the future and at most 72h
 * away, and usable weekly >= 15. Once qualified, it stays eligible for that
 * same weekly window (reset within 5 min tolerance) until usable < 1, so the
 * last 15% is burnt too.
 *
 * A qualified pool is AVAILABLE NOW when its 5-hour window has usable >= 1,
 * or is absent, or is not started, or its reset time has already passed. An
 * exhausted 5-hour window only pauses it.
 *
 * The reading must be FRESH: error, unavailable, paused, switched-off,
 * hidden or stale accounts are excluded. For Claude, the existing
 * claudeLive freshness helper decides ("Last known" is excluded, "Recent"
 * is fine). Unknown or non-finite values exclude the pool.
 *
 * WINNER: earliest weekly reset among qualified, available pools. Resets
 * within 10 min of each other: larger usable wins, then fixed account
 * order. No winner is a normal state: show nothing.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** A pool qualifies when its weekly reset is at most this far away. */
export const USE_FIRST_MAX_RESET_HORIZON_MS = 72 * HOUR_MS;
/** A pool qualifies when usable weekly is at least this many points. */
export const USE_FIRST_MIN_USABLE_WEEKLY = 15;
/** Sticky eligibility ends when usable drops below this. */
export const USE_FIRST_MIN_USABLE_STICKY = 1;
/** Reserve held back on the main Codex account, in both windows. */
export const USE_FIRST_CODEX_MAIN_RESERVE = 5;
/** Two resets within this tolerance name the same weekly window. */
export const USE_FIRST_SAME_WINDOW_TOLERANCE_MS = 5 * MINUTE_MS;
/** Resets within this window of each other tie on reset time. */
export const USE_FIRST_TIE_TOLERANCE_MS = 10 * MINUTE_MS;

/** localStorage key for the sticky-eligibility memory. */
export const USE_FIRST_STORAGE_KEY = "limitscope:use-first:sticky:v1";

/**
 * One pool that can win "use first": a weekly window paired with its
 * 5-hour (or family short-term) window on one account.
 */
type UseFirstPoolDef = {
  /** Stable key for the sticky-eligibility memory. */
  poolKey: string;
  /** The account id this pool belongs to. */
  accountId: string;
  /** Exact wire label of the weekly window. */
  weeklyLabel: string;
  /** Exact wire label of the short-term (5-hour / family) window. */
  shortLabel: string;
  /** Reserve in percentage points, subtracted in both windows. */
  reserve: number;
  /** Fixed account order for tie-breaking (lower wins). */
  accountOrder: number;
  /** Family name for the detail-card line (Antigravity only). */
  familyName?: string;
};

/**
 * The five pools, in fixed account order. The order is the final
 * tie-breaker when two resets are within 10 min and usable is equal.
 */
const POOLS: readonly UseFirstPoolDef[] = [
  {
    poolKey: "openai-codex:main",
    accountId: "openai-codex",
    weeklyLabel: "Weekly",
    shortLabel: "5-hour",
    reserve: USE_FIRST_CODEX_MAIN_RESERVE,
    accountOrder: 0,
  },
  {
    poolKey: "openai-codex:secondary",
    accountId: "openai-codex:secondary",
    weeklyLabel: "Weekly",
    shortLabel: "5-hour",
    reserve: 0,
    accountOrder: 1,
  },
  {
    poolKey: "claude-code:main",
    accountId: "claude-code",
    weeklyLabel: "7-day",
    shortLabel: "5-hour",
    reserve: 0,
    accountOrder: 2,
  },
  {
    poolKey: "antigravity:gemini",
    accountId: "antigravity",
    weeklyLabel: "Gemini Weekly",
    shortLabel: "Gemini",
    reserve: 0,
    accountOrder: 3,
    familyName: "Gemini",
  },
  {
    poolKey: "antigravity:claude",
    accountId: "antigravity",
    weeklyLabel: "Claude Weekly",
    shortLabel: "Claude",
    reserve: 0,
    accountOrder: 4,
    familyName: "Claude",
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
  /** The weekly window's reset time (RFC-3339). */
  weeklyResetAt: string;
  /** Family name for Antigravity pools, undefined otherwise. */
  familyName?: string;
};

/** One sticky-eligibility entry as persisted. */
type StickyEntry = {
  poolKey: string;
  resetAt: string;
};

/** The persisted shape. */
type StickyStore = {
  entries: StickyEntry[];
};

// ---------- Sticky-eligibility memory ----------

let memoryFallback: StickyStore = { entries: [] };
/** True when memory holds newer data than localStorage (a write failed). */
let memoryDirty = false;

function safeParseStore(raw: string | null): StickyStore {
  if (!raw) return { entries: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("entries" in parsed) ||
      !Array.isArray((parsed as StickyStore).entries)
    ) {
      return { entries: [] };
    }
    const entries: StickyEntry[] = [];
    for (const entry of (parsed as StickyStore).entries) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as StickyEntry).poolKey === "string" &&
        typeof (entry as StickyEntry).resetAt === "string" &&
        !Number.isNaN(Date.parse((entry as StickyEntry).resetAt))
      ) {
        entries.push({
          poolKey: (entry as StickyEntry).poolKey,
          resetAt: (entry as StickyEntry).resetAt,
        });
      }
    }
    return { entries };
  } catch {
    return { entries: [] };
  }
}

function loadStore(): StickyStore {
  // After a failed write, memory holds newer data than localStorage.
  if (memoryDirty) return memoryFallback;
  try {
    if (typeof localStorage === "undefined") return memoryFallback;
    return safeParseStore(localStorage.getItem(USE_FIRST_STORAGE_KEY));
  } catch {
    return memoryFallback;
  }
}

function saveStore(store: StickyStore): void {
  memoryFallback = store;
  try {
    if (typeof localStorage === "undefined") {
      memoryDirty = true;
      return;
    }
    localStorage.setItem(USE_FIRST_STORAGE_KEY, JSON.stringify(store));
    memoryDirty = false;
  } catch {
    // Write failed (quota, private mode): prefer memory on next load.
    memoryDirty = true;
  }
}

/**
 * Drop sticky entries whose reset has passed, and return the cleaned store.
 * Called on every computation so expired windows never linger.
 */
function pruneExpired(store: StickyStore, nowMs: number): StickyStore {
  const entries = store.entries.filter((entry) => {
    const resetMs = Date.parse(entry.resetAt);
    return Number.isFinite(resetMs) && resetMs > nowMs;
  });
  if (entries.length === store.entries.length) return store;
  const pruned = { entries };
  saveStore(pruned);
  return pruned;
}

/**
 * Record that a pool qualified for its current weekly window. Only the
 * pool key and the reset time are remembered.
 */
function rememberQualification(poolKey: string, resetAt: string): void {
  const store = loadStore();
  const entries = store.entries.filter((e) => e.poolKey !== poolKey);
  entries.push({ poolKey, resetAt });
  saveStore({ entries });
}

/**
 * Check whether a pool was previously qualified for the same weekly window
 * (reset within 5 min tolerance) and still has usable >= 1.
 */
function isStickyEligible(
  poolKey: string,
  weeklyResetAt: string,
  usableWeekly: number,
  nowMs: number,
): boolean {
  if (usableWeekly < USE_FIRST_MIN_USABLE_STICKY) return false;
  const store = pruneExpired(loadStore(), nowMs);
  const entry = store.entries.find((e) => e.poolKey === poolKey);
  if (!entry) return false;
  const entryResetMs = Date.parse(entry.resetAt);
  const currentResetMs = Date.parse(weeklyResetAt);
  if (!Number.isFinite(entryResetMs) || !Number.isFinite(currentResetMs)) {
    return false;
  }
  return (
    Math.abs(entryResetMs - currentResetMs) <= USE_FIRST_SAME_WINDOW_TOLERANCE_MS
  );
}

// ---------- Freshness ----------

/**
 * The exact same `stale` flag the floating item computes in
 * `floatingQuotaItems`: for Claude it is `status.className === "stale"`
 * (which covers claudeLive "last-known" AND the no-live-block statusLine
 * fallback); for every other provider it is `isStaleSnapshot(usage) ||
 * status.className === "stale"`. An account whose floating item is stale,
 * for any reason and any provider, must never win.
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
 * Whether an account's reading is fresh enough to consider. Excludes
 * error, unavailable, paused, switched-off, hidden or stale accounts.
 * The stale check uses the exact same source of truth as the floating
 * item's `stale` flag.
 */
function isAccountFresh(usage: ProviderUsage, now: Date): boolean {
  if (usage.monitoringPaused === true) return false;
  if (usage.health === "error") return false;
  if (usage.health === "unavailable") return false;
  if (usage.error) return false;
  if (computeStaleFlag(usage, now)) return false;
  return true;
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
 * Returns null when no pool qualifies (a normal state: show nothing).
 *
 * The function is pure apart from the sticky-eligibility memory, which it
 * reads and prunes but only writes when a new pool qualifies.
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
    weeklyResetMs: number;
    usableWeekly: number;
    weeklyResetAt: string;
  };
  const candidates: Candidate[] = [];
  const newlyQualified: Array<{ poolKey: string; resetAt: string }> = [];

  for (const pool of POOLS) {
    const usage = byId.get(pool.accountId);
    if (!usage) continue;
    if (!isAccountFresh(usage, now)) continue;

    const weekly = findWindow(usage, pool.weeklyLabel);
    if (!weekly) continue;
    if (!Number.isFinite(weekly.usedPercent)) continue;

    const weeklyResetMs = parseReset(weekly.resetAt);
    if (weeklyResetMs === null) continue;

    // The weekly reset must be in the future.
    if (weeklyResetMs <= nowMs) continue;

    const usableWeekly = usablePercent(weekly.usedPercent, pool.reserve);
    if (!Number.isFinite(usableWeekly)) continue;

    // Qualification: reset within 72h and usable >= 15, OR sticky-eligible
    // for the same weekly window with usable >= 1.
    const withinHorizon =
      weeklyResetMs - nowMs <= USE_FIRST_MAX_RESET_HORIZON_MS;
    const freshQualifies =
      withinHorizon && usableWeekly >= USE_FIRST_MIN_USABLE_WEEKLY;
    const stickyQualifies = isStickyEligible(
      pool.poolKey,
      weekly.resetAt!,
      usableWeekly,
      nowMs,
    );

    if (!freshQualifies && !stickyQualifies) continue;

    if (freshQualifies && !stickyQualifies) {
      newlyQualified.push({ poolKey: pool.poolKey, resetAt: weekly.resetAt! });
    }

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
        } else if (usableShort >= USE_FIRST_MIN_USABLE_STICKY) {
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

    candidates.push({
      pool,
      weeklyResetMs,
      usableWeekly,
      weeklyResetAt: weekly.resetAt!,
    });
  }

  // Persist newly qualified pools.
  for (const entry of newlyQualified) {
    rememberQualification(entry.poolKey, entry.resetAt);
  }

  if (candidates.length === 0) return null;

  // Winner: earliest weekly reset first. Then, only among pools within
  // 10 min of that earliest reset, larger usable wins, then fixed account
  // order. This two-pass approach is transitive: a pairwise comparator
  // that mixes reset distance with usable can produce cycles (A beats B
  // on usable, B beats C on usable, C beats A on reset distance).
  const earliestResetMs = Math.min(
    ...candidates.map((c) => c.weeklyResetMs),
  );
  const tied = candidates.filter(
    (c) => c.weeklyResetMs - earliestResetMs <= USE_FIRST_TIE_TOLERANCE_MS,
  );
  tied.sort((a, b) => {
    if (a.usableWeekly !== b.usableWeekly) {
      return b.usableWeekly - a.usableWeekly;
    }
    return a.pool.accountOrder - b.pool.accountOrder;
  });

  const winner = tied[0];
  return {
    accountId: winner.pool.accountId,
    poolKey: winner.pool.poolKey,
    usableWeekly: winner.usableWeekly,
    weeklyResetAt: winner.weeklyResetAt,
    ...(winner.pool.familyName ? { familyName: winner.pool.familyName } : {}),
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
    Math.round(a.usableWeekly) === Math.round(b.usableWeekly)
  );
}

/**
 * Clear the sticky-eligibility memory. Exposed for tests.
 */
export function clearUseFirstMemory(): void {
  memoryFallback = { entries: [] };
  memoryDirty = false;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(USE_FIRST_STORAGE_KEY);
    }
  } catch {
    // Ignore.
  }
}
