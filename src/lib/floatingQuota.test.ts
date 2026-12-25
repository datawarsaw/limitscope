import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ApiWallet, LimitWindow, ProviderUsage } from "../types";
import { grokBotFor } from "./grokBot";
import {
  ANTIGRAVITY_DETAIL_CARD_WIDTH,
  API_WALLETS_DETAIL_ID,
  DETAIL_CARD_WIDTH,
  DOCK_FLAME_METER_GAP,
  DOCK_FLAME_SIZE,
  DOCK_HEIGHT,
  DOCK_METER_HEIGHT,
  DOCK_METER_TOP,
  DOCK_WALLET_DOT_RADIUS,
  FLOATING_WINDOW_HEIGHT,
  WALLET_SLOT_WIDTH,
  clampPopoverAlign,
  detailCardWidth,
  dockMeterRects,
  dockSeparatorLefts,
  dockUseFirstFlameRect,
  dockWalletDotRect,
  floatingBarWidth,
  floatingClickAction,
  floatingDetailRowLabel,
  floatingItemLabel,
  floatingPrimaryWindow,
  floatingQuotaItems,
  floatingWalletBalanceText,
  floatingWalletSlotLabel,
  floatingWalletSlotState,
  floatingWalletItem,
  floatingWalletItems,
  floatingWalletLabel,
  floatingWindowHeight,
  haloMeterRects,
  haloWalletRect,
  primaryResetTarget,
  primaryResetWindow,
} from "./floatingQuota";

const CHECKED_AT = "2026-09-28T10:00:00.000Z";
const SOURCE_AT = "2026-09-28T09:50:00.000Z";
const RESET_AT = "2026-09-28T18:24:00.000Z";

function limit(label: string, usedPercent: number, resetAt?: string): LimitWindow {
  return resetAt ? { label, usedPercent, resetAt } : { label, usedPercent };
}

function usage(
  id: string,
  limits: LimitWindow[],
  extra: Partial<ProviderUsage> = {},
): ProviderUsage {
  return {
    id,
    name: extra.name ?? id,
    status: "ok",
    health: "live",
    checkedAt: CHECKED_AT,
    limits,
    ...extra,
  };
}

describe("floatingQuotaItems", () => {
  it("renders production providers in registry order and omits simulated ones", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [limit("Weekly", 68)], { name: "OpenAI / Codex" }),
      usage("claude", [limit("5-hour", 88)], { simulated: true, name: "Claude" }),
      usage("zai", [limit("Weekly", 22)], { name: "Z.ai" }),
      usage("grok", [limit("30-day", 47)], { simulated: true }),
      usage("opencode-go", [limit("5-hour", 41)], { name: "OpenCode Go" }),
      usage("antigravity", [limit("Weekly", 12)], { name: "Google Antigravity" }),
    ]);

    expect(items.map((item) => item.providerId)).toEqual([
      "openai-codex",
      "zai",
      "opencode-go",
      "antigravity",
    ]);
    expect(items.map((item) => item.state)).toEqual([
      "healthy",
      "healthy",
      "healthy",
      "healthy",
    ]);
  });

  it("keeps a real usage when a simulated one shares its id", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [limit("Weekly", 90)], { simulated: true }),
      usage("openai-codex", [limit("Weekly", 68)]),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0].percent).toBe(68);
  });

  it("selects the designated long-term window and ignores malformed ones", () => {
    const items = floatingQuotaItems([
      usage("zai", [
        limit("5-hour", 90, "2026-09-28T12:00:00.000Z"),
        limit("Broken", Number.NaN),
        limit("Out of range", 140),
        limit("   ", 99),
        limit("Weekly", 63.6, RESET_AT),
      ]),
    ]);

    expect(items[0]).toMatchObject({
      percent: 64,
      windowLabel: "Weekly",
      resetAt: RESET_AT,
      state: "healthy",
    });
  });

  it("does not average or sum windows", () => {
    const items = floatingQuotaItems([
      usage("opencode-go", [limit("5-hour", 20), limit("Weekly", 80)]),
    ]);

    expect(items[0].percent).toBe(80);
  });

  it("keeps the first real usage when a provider id is repeated", () => {
    const items = floatingQuotaItems([
      usage("opencode-go", [limit("Weekly", 50)]),
      usage("opencode-go", [limit("Weekly", 90)]),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0].percent).toBe(50);
  });

  it("shows a provider with no usable window as unavailable", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", []),
      usage("zai", [limit("Weekly", Number.NaN), limit("", 12)]),
      usage("opencode-go", [limit("Weekly", 41)]),
    ]);

    expect(items.map((item) => item.providerId)).toEqual([
      "openai-codex",
      "zai",
      "opencode-go",
    ]);
    expect(items[0]).toMatchObject({
      state: "unavailable",
      percent: null,
      windowLabel: null,
    });
    expect(items[1].state).toBe("unavailable");
    expect(items[2].state).toBe("healthy");
  });

  it("keeps a stale provider visibly stale, including its percentage", () => {
    const items = floatingQuotaItems([
      usage("antigravity", [limit("Weekly", 8, RESET_AT)], {
        status: "stale",
        health: "stale",
        sourceUpdatedAt: SOURCE_AT,
        dataFreshness: "stale",
        name: "Google Antigravity",
      }),
    ]);

    expect(items[0]).toMatchObject({
      state: "stale",
      stale: true,
      percent: 8,
      statusLabel: "Stale",
      statusClass: "stale",
    });
    expect(items[0].state).not.toBe("healthy");
    expect(floatingItemLabel(items[0])).toContain("stale");
  });

  it("keeps an error with last-good data from looking healthy", () => {
    const items = floatingQuotaItems([
      usage(
        "opencode-go",
        [limit("5-hour", 41), limit("Weekly", 71, RESET_AT)],
        {
          status: "error",
          health: "error",
          error: "Refresh failed: HTTP 503",
          name: "OpenCode Go",
        },
      ),
    ]);

    expect(items[0]).toMatchObject({
      state: "error",
      percent: 71,
      windowLabel: "Weekly",
      error: "Refresh failed: HTTP 503",
      statusLabel: "Refresh failed",
    });
    expect(items[0].state).not.toBe("healthy");
    expect(floatingItemLabel(items[0])).toContain("error");
  });

  it("keeps a stale marker when a failed refresh retained stale data", () => {
    const items = floatingQuotaItems([
      usage("antigravity", [limit("Weekly", 12)], {
        status: "error",
        health: "error",
        error: "Refresh failed: cache unreadable",
        dataFreshness: "stale",
        sourceUpdatedAt: SOURCE_AT,
      }),
    ]);

    expect(items[0].state).toBe("error");
    expect(items[0].stale).toBe(true);
    expect(items[0].percent).toBe(12);
  });

  it("shows an error with no retained window as an error, not a healthy dash", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [], {
        status: "error",
        health: "error",
        error: "Refresh failed: not signed in",
        name: "OpenAI / Codex",
      }),
    ]);

    expect(items[0]).toMatchObject({
      state: "error",
      percent: null,
      error: "Refresh failed: not signed in",
    });
    expect(floatingItemLabel(items[0])).toContain("unavailable");
    expect(floatingItemLabel(items[0])).toContain("error");
  });

  it("surfaces cooldown and unavailable health without reading them as healthy", () => {
    // Cooldown with retained data: the number stays, the state is a failure.
    const cooldown = floatingQuotaItems([
      usage("openai-codex", [limit("Weekly", 33, RESET_AT)], {
        status: "error",
        health: "cooldown",
        errorCategory: "unexpected_response",
        errorHttpStatus: 429,
        name: "OpenAI / Codex",
      }),
    ])[0];
    expect(cooldown).toMatchObject({
      state: "error",
      percent: 33,
      statusLabel: "Cooldown",
      statusClass: "error",
      stale: false,
    });
    expect(floatingItemLabel(cooldown)).toContain("Cooldown");

    // Unavailable (no retained data): no number is invented.
    const unavailable = floatingQuotaItems([
      usage("grok", [], {
        status: "error",
        health: "unavailable",
        errorCategory: "credential_missing",
        name: "Grok (xAI)",
      }),
    ])[0];
    expect(unavailable).toMatchObject({
      state: "error",
      percent: null,
      statusLabel: "Unavailable",
    });
    expect(floatingItemLabel(unavailable)).toContain("Unavailable");
  });

  it("opens a quick view for every compact state", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [limit("Weekly", 68)]),
      usage("zai", [], { status: "unknown", health: "unknown" }),
      usage("opencode-go", [limit("Weekly", 10)], { status: "error", health: "error", error: "nope" }),
    ]);

    expect(items.map(floatingClickAction)).toEqual([
      { type: "quick-view", providerId: "openai-codex" },
      { type: "quick-view", providerId: "zai" },
      { type: "quick-view", providerId: "opencode-go" },
    ]);
  });
});

describe("primary reset and window context", () => {
  it("counts down the selected primary window, not the farthest reset", () => {
    // The floating bar's headline number is the designated long-term window,
    // so its countdown describes that same window — even when a shorter
    // window's reset lies farther in the future.
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("5-hour", 90, "2026-09-28T14:00:00.000Z"),
        limit("Weekly", 30, "2026-10-04T18:24:00.000Z"),
        limit("30-day", 12, "2026-10-28T18:24:00.000Z"),
      ]),
    ]);

    expect(items[0]).toMatchObject({
      percent: 30,
      windowLabel: "Weekly",
      resetAt: "2026-10-04T18:24:00.000Z",
    });
    expect(items[0].primaryReset).toEqual({
      label: "Weekly",
      resetAt: "2026-10-04T18:24:00.000Z",
    });
  });

  it("never qualifies a window without a reset time, and breaks ties by provider order", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("5-hour", 20, "2026-09-28T12:00:00.000Z"),
        limit("Weekly", 30, RESET_AT),
        limit("Monthly", 10),
      ]),
      usage("zai", [
        limit("Weekly A", 10, RESET_AT),
        limit("Weekly B", 20, RESET_AT),
      ]),
    ]);

    expect(items[0].primaryReset).toEqual({ label: "Weekly", resetAt: RESET_AT });
    expect(items[1].primaryReset).toEqual({ label: "Weekly A", resetAt: RESET_AT });
    expect(primaryResetWindow(usage("grok", [limit("Weekly", 12)]))).toBeNull();
  });

  it("features Antigravity's primary quota window, not the farthest family reset", () => {
    // Live-shaped data (2026-10): the Gemini weekly window is the most-used
    // window but resets days before the Claude weekly window.
    const items = floatingQuotaItems([
      usage(
        "antigravity",
        [
          limit("Gemini", 0, "2026-10-02T13:26:33.000Z"),
          limit("Gemini Weekly", 43.05, "2026-10-04T21:32:12.000Z"),
          limit("Claude", 0, "2026-10-02T13:26:33.000Z"),
          limit("Claude Weekly", 38.19, "2026-10-07T15:25:06.000Z"),
        ],
        { name: "Google Antigravity" },
      ),
    ]);

    expect(items[0].primaryReset).toEqual({
      label: "Gemini Weekly",
      resetAt: "2026-10-04T21:32:12.000Z",
    });
  });

  it("falls back to the longest reset when Antigravity's primary window has no reset time", () => {
    const items = floatingQuotaItems([
      usage(
        "antigravity",
        [
          limit("Gemini Weekly", 43.05),
          limit("Claude Weekly", 38.19, "2026-10-07T15:25:06.000Z"),
        ],
        { name: "Google Antigravity" },
      ),
    ]);

    expect(items[0].primaryReset).toEqual({
      label: "Claude Weekly",
      resetAt: "2026-10-07T15:25:06.000Z",
    });
  });

  it("counts down the selected primary window for every provider, not the farthest reset", () => {
    // OpenCode Go's designated 30-day window is absent, so the longest
    // declared period wins the fallback — a tie, broken by provider order —
    // and the countdown follows it rather than the farthest reset.
    const items = floatingQuotaItems([
      usage("opencode-go", [
        limit("Gemini Weekly", 43.05, "2026-10-04T21:32:12.000Z"),
        limit("Claude Weekly", 38.19, "2026-10-07T15:25:06.000Z"),
      ]),
    ]);

    expect(items[0].percent).toBe(43);
    expect(items[0].windowLabel).toBe("Gemini Weekly");
    expect(items[0].primaryReset).toEqual({
      label: "Gemini Weekly",
      resetAt: "2026-10-04T21:32:12.000Z",
    });
  });

  it("keeps the full usable window list for the expanded view and drops malformed ones", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("5-hour", 90, "2026-09-28T14:00:00.000Z"),
        limit("Broken", Number.NaN),
        limit("Out of range", 140),
        limit("   ", 50),
        limit("Weekly", 30, RESET_AT),
      ]),
    ]);

    expect(items[0].windows).toEqual([
      { label: "5-hour", usedPercent: 90, resetAt: "2026-09-28T14:00:00.000Z" },
      { label: "Weekly", usedPercent: 30, resetAt: RESET_AT },
    ]);
  });

  it("carries the display-safe account label only when the provider proves one", () => {
    const items = floatingQuotaItems([
      usage("grok", [limit("Weekly", 12, RESET_AT)], {
        account: { label: "key ··3456" },
      }),
      usage("zai", [limit("Weekly", 22, RESET_AT)]),
    ]);

    expect(items[0].accountLabel).toBe("key ··3456");
    expect(items[1].accountLabel).toBeUndefined();
  });

  it("speaks the remaining perspective in the compact label", () => {
    const items = floatingQuotaItems([
      usage("zai", [limit("Weekly", 22, RESET_AT)], { name: "Z.ai" }),
    ]);

    expect(floatingItemLabel(items[0])).toContain("78% remaining");
    expect(floatingItemLabel(items[0])).toContain("Weekly");
  });
});

describe("floating primary quota selection", () => {
  it("designates Codex's 7-day window even when the 5-hour window is more depleted", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [limit("5-hour", 95, RESET_AT), limit("Weekly", 30, RESET_AT)], {
        name: "OpenAI / Codex",
      }),
    ]);

    expect(items[0]).toMatchObject({ percent: 30, windowLabel: "Weekly" });
    expect(floatingItemLabel(items[0])).toContain("70% remaining");
  });

  it("designates Grok's weekly credits over the on-demand balance", () => {
    const items = floatingQuotaItems([
      usage("grok", [limit("Weekly credits", 25, RESET_AT), limit("On-demand", 90)], {
        name: "Grok (xAI)",
      }),
    ]);

    expect(items[0]).toMatchObject({ percent: 25, windowLabel: "Weekly credits" });
  });

  it("carries the runtime's Grok Bot observation onto the floating item", () => {
    // The main dashboard renders the runtime's passive Grok Bot observation
    // (GrokBotPanel). The floating card must show the same pool, so the
    // observation rides the floating item.
    const grokBot = {
      planName: "X Premium+",
      usedPercent: 17.66,
      resetAt: RESET_AT,
    };
    const items = floatingQuotaItems([
      usage("grok", [limit("Weekly credits", 25, RESET_AT)], {
        name: "Grok (xAI)",
        grokBot,
      }),
    ]);

    expect(items[0].grokBot).toEqual(grokBot);
    // The observation stays supplemental: it never becomes the segment's
    // quota, which remains the xAI weekly-credit window.
    expect(items[0]).toMatchObject({ percent: 25, windowLabel: "Weekly credits" });
  });

  it("carries the same Grok Bot observation the main dashboard renders", () => {
    // One source, two surfaces: the main dashboard reads the observation off
    // the provider entry (grokBotFor), and the floating item now carries the
    // very same observation. They can never disagree about Grok's usage.
    const usageWithObservation = usage(
      "grok",
      [limit("Weekly credits", 25, RESET_AT)],
      {
        name: "Grok (xAI)",
        grokBot: { planName: "X Premium+", usedPercent: 17.66 },
      },
    );

    expect(grokBotFor(usageWithObservation)).toEqual({
      planName: "X Premium+",
      usedPercent: 17.66,
    });
    expect(floatingQuotaItems([usageWithObservation])[0].grokBot).toEqual(
      grokBotFor(usageWithObservation),
    );
  });

  it("carries no Grok Bot observation for other providers", () => {
    const items = floatingQuotaItems([
      usage("zai", [limit("Weekly", 25, RESET_AT)], {
        name: "Z.ai",
        // A malformed payload on another provider must never surface as a
        // Grok observation: only the Grok entry can carry one.
        grokBot: { usedPercent: 17.66 },
      }),
    ]);

    expect(items[0].grokBot).toBeUndefined();
  });

  it("drops a malformed Grok Bot observation instead of carrying it", () => {
    const items = floatingQuotaItems([
      usage("grok", [limit("Weekly credits", 25, RESET_AT)], {
        name: "Grok (xAI)",
        grokBot: { usedPercent: Number.NaN },
      }),
    ]);

    expect(items[0].grokBot).toBeUndefined();
  });

  it("designates OpenCode Go's 30-day window over both shorter windows", () => {
    const items = floatingQuotaItems([
      usage("opencode-go", [
        limit("5-hour", 95, RESET_AT),
        limit("Weekly", 90, RESET_AT),
        limit("30-day", 40, RESET_AT),
      ]),
    ]);

    expect(items[0]).toMatchObject({ percent: 40, windowLabel: "30-day" });
  });

  it("designates Z.ai's weekly pool over the 5-hour pool", () => {
    const items = floatingQuotaItems([
      usage("zai", [limit("5-hour", 80, RESET_AT), limit("Weekly", 25, RESET_AT)], {
        name: "Z.ai",
      }),
    ]);

    expect(items[0]).toMatchObject({ percent: 25, windowLabel: "Weekly" });
  });

  it("designates the Qwen Token Plan monthly window", () => {
    const items = floatingQuotaItems([
      usage(
        "qwen-token-plan",
        [limit("Monthly", 43.78, "2026-11-16T16:00:00.000Z")],
        { name: "Qwen Token Plan" },
      ),
    ]);

    expect(items[0]).toMatchObject({
      percent: 44,
      usedPercent: 43.78,
      windowLabel: "Monthly",
    });
  });

  it("designates the MiniMax Token Plan weekly window over its 5-hour window", () => {
    // The MiniMax subscription reports both a five-hour and a weekly pool.
    // The weekly pool is the plan-level budget the floating bar answers
    // "how much long-term quota do I have left?" with - never whichever
    // window happens to be most depleted right now.
    const items = floatingQuotaItems([
      usage(
        "minimax-token-plan",
        [
          limit("5-hour", 62, "2026-10-22T07:01:06.447Z"),
          limit("Weekly", 18, "2026-10-29T02:01:06.447Z"),
        ],
        { name: "MiniMax Token Plan" },
      ),
    ]);

    expect(items[0]).toMatchObject({
      percent: 18,
      usedPercent: 18,
      windowLabel: "Weekly",
    });
  });

  it("keeps the MiniMax 5-hour window in the popover inventory", () => {
    const items = floatingQuotaItems([
      usage(
        "minimax-token-plan",
        [
          limit("5-hour", 62, "2026-10-22T07:01:06.447Z"),
          limit("Weekly", 18, "2026-10-29T02:01:06.447Z"),
        ],
        { name: "MiniMax Token Plan" },
      ),
    ]);

    expect(items[0].windows.map((row) => row.label)).toEqual([
      "5-hour",
      "Weekly",
    ]);
    expect(items[0].primaryReset).toEqual({
      label: "Weekly",
      resetAt: "2026-10-29T02:01:06.447Z",
    });
  });

  it("designates the Mistral Vibe budget as the primary window over the API budget", () => {
    // The Vibe allowance is the budget the user acts on; the API budget
    // stays its independent sibling, even when it is the more depleted one.
    const items = floatingQuotaItems([
      usage(
        "mistral",
        [
          limit("Vibe Budget", 0.27, "2026-12-01T00:00:00.000Z"),
          limit("API Budget", 14.12, "2026-12-01T00:00:00.000Z"),
        ],
        { name: "Mistral" },
      ),
    ]);

    expect(items[0]).toMatchObject({
      percent: 0,
      usedPercent: 0.27,
      windowLabel: "Vibe Budget",
    });
    expect(items[0].windows.map((row) => row.label)).toEqual([
      "Vibe Budget",
      "API Budget",
    ]);
    expect(items[0].primaryReset).toEqual({
      label: "Vibe Budget",
      resetAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("carries the Mistral budget observation onto the floating item", () => {
    const mistralBudgets = {
      planName: "EDU",
      rows: [
        {
          key: "vibe",
          label: "Vibe Budget",
          available: true,
          currency: "EUR",
          totalCents: 12750,
          usedCents: 34,
          remainingCents: 12716,
          usedPercent: 0.27,
          resetAt: "2026-12-01T00:00:00.000Z",
          amountDerived: true,
        },
      ],
    };
    const items = floatingQuotaItems([
      usage("mistral", [limit("Vibe Budget", 0.27, "2026-12-01T00:00:00.000Z")], {
        name: "Mistral",
        mistralBudgets,
      }),
    ]);
    expect(items[0].mistralBudgets).toEqual(mistralBudgets);

    // A runtime that sent no observation leaves the item without one: the
    // card then falls back to the generic window list.
    const plain = floatingQuotaItems([
      usage("mistral", [limit("Vibe Budget", 0.27, "2026-12-01T00:00:00.000Z")], {
        name: "Mistral",
      }),
    ]);
    expect(plain[0].mistralBudgets).toBeUndefined();
  });

  it("leaves every non-Claude provider's primary window untouched", () => {
    const cases: [string, string][] = [
      ["openai-codex", "Weekly"],
      ["antigravity", "Gemini Weekly"],
      ["grok", "Weekly credits"],
      ["opencode-go", "30-day"],
      ["zai", "Weekly"],
      ["qwen-token-plan", "Monthly"],
      ["minimax-token-plan", "Weekly"],
      ["opendesign", "7-day"],
    ];
    for (const [id, expected] of cases) {
      const items = floatingQuotaItems([
        usage(
          id,
          [limit(expected, 10, RESET_AT), limit("Other window", 99, RESET_AT)],
          { name: id },
        ),
      ]);
      expect(items[0].windowLabel, id).toBe(expected);
    }
  });

  it("leads Claude Code with the weekly window like every other provider's long-term window", () => {
    const items = floatingQuotaItems([
      usage(
        "claude-code",
        [limit("5-hour", 23.5, RESET_AT), limit("7-day", 41.2, RESET_AT)],
        { name: "Claude Code" },
      ),
    ]);
    expect(items[0].windowLabel).toBe("7-day");
    expect(items[0].usedPercent).toBe(41.2);
    // Percent, label and countdown all describe the leading window.
    expect(items[0].primaryReset).toEqual({ label: "7-day", resetAt: RESET_AT });
  });

  it("keeps the weekly window leading whatever the 5-hour window reads", () => {
    const items = floatingQuotaItems([
      usage(
        "claude-code",
        [limit("5-hour", 90, RESET_AT), limit("7-day", 41.2, RESET_AT)],
        { name: "Claude Code" },
      ),
    ]);
    expect(items[0].windowLabel).toBe("7-day");
    expect(items[0].usedPercent).toBe(41.2);
  });

  it("falls back to the 5-hour window when no usable 7-day window exists", () => {
    const items = floatingQuotaItems([
      usage(
        "claude-code",
        [limit("5-hour", 23.5, RESET_AT)],
        { name: "Claude Code" },
      ),
    ]);
    expect(items[0].windowLabel).toBe("5-hour");
    expect(items[0].usedPercent).toBe(23.5);
  });

  it("lets Claude Code's weekly window lead when the 5-hour window has not started", () => {
    const items = floatingQuotaItems([
      usage(
        "claude-code",
        [limit("5-hour", 0), limit("7-day", 38, RESET_AT)],
        { name: "Claude Code" },
      ),
    ]);
    expect(items[0].windowLabel).toBe("7-day");
    // A 5-hour window that has not started is never summarized as a 0%
    // reading: the row says so instead.
    expect(items[0].windows).toEqual([
      expect.objectContaining({ label: "5-hour", usedPercent: 0, notStarted: true }),
      expect.objectContaining({ label: "7-day", usedPercent: 38 }),
    ]);
  });

  it("never presents a not-started 5-hour window as the bar's reading", () => {
    const items = floatingQuotaItems([
      usage(
        "claude-code",
        [limit("5-hour", 0)],
        { name: "Claude Code" },
      ),
    ]);
    // No usable reading exists: the segment stays unavailable rather than
    // showing a fabricated 0%.
    expect(items[0].windowLabel).toBeNull();
    expect(items[0].percent).toBeNull();
    expect(items[0].windows).toEqual([
      expect.objectContaining({ label: "5-hour", usedPercent: 0, notStarted: true }),
    ]);
  });

  it("keeps Antigravity's families separate: Gemini Weekly over a depleted Claude Weekly", () => {
    // The task's example shape: the Claude family is nearly exhausted while
    // the Gemini weekly pool still has 70% left. The collapsed segment speaks
    // for Gemini Weekly — never the max across families.
    const items = floatingQuotaItems([
      usage(
        "antigravity",
        [
          limit("Gemini", 0, "2026-10-02T13:26:33.000Z"),
          limit("Gemini Weekly", 30, "2026-10-04T21:32:12.000Z"),
          limit("Claude", 0, "2026-10-02T13:26:33.000Z"),
          limit("Claude Weekly", 99, "2026-10-07T15:25:06.000Z"),
        ],
        { name: "Google Antigravity" },
      ),
    ]);

    expect(items[0]).toMatchObject({
      percent: 30,
      usedPercent: 30,
      windowLabel: "Gemini Weekly",
      resetAt: "2026-10-04T21:32:12.000Z",
    });
    // Percentage, identity, and primary countdown all describe one window.
    expect(items[0].primaryReset).toEqual({
      label: "Gemini Weekly",
      resetAt: "2026-10-04T21:32:12.000Z",
    });
    expect(floatingItemLabel(items[0])).toContain("70% remaining");
    expect(floatingItemLabel(items[0])).toContain("Gemini Weekly");
  });

  it("keeps a weekly window weekly near its reset instead of re-reading it by reset distance", () => {
    // The weekly window resets in 30 minutes — sooner than the 5-hour
    // window's reset — but selection follows the declared period, never the
    // time remaining, so the primary cannot flip to the shorter window.
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("5-hour", 20, "2026-09-28T14:00:00.000Z"),
        limit("Weekly", 30, "2026-09-28T10:30:00.000Z"),
      ]),
    ]);

    expect(items[0]).toMatchObject({
      percent: 30,
      windowLabel: "Weekly",
      resetAt: "2026-09-28T10:30:00.000Z",
    });
    expect(items[0].primaryReset).toEqual({
      label: "Weekly",
      resetAt: "2026-09-28T10:30:00.000Z",
    });
  });

  it("falls back to the longest declared period when the preferred window is malformed", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("Weekly", Number.NaN),
        limit("5-hour", 90, RESET_AT),
        limit("Daily", 20),
        limit("3-day", 10),
      ]),
    ]);

    // The usable window with the longest declared period — 3-day, not the
    // most depleted 5-hour window.
    expect(items[0]).toMatchObject({ percent: 10, windowLabel: "3-day" });
  });

  it("falls back deterministically when Antigravity's Gemini Weekly is absent", () => {
    // No Gemini weekly window: the usable window with the longest declared
    // period is the Claude family's weekly — a predictable stand-in, still
    // never an average across families.
    const items = floatingQuotaItems([
      usage("antigravity", [
        limit("Gemini", 0, RESET_AT),
        limit("Claude", 0, RESET_AT),
        limit("Claude Weekly", 99, RESET_AT),
      ]),
    ]);

    expect(items[0]).toMatchObject({ percent: 99, windowLabel: "Claude Weekly" });
    expect(floatingItemLabel(items[0])).toContain("1% remaining");
  });

  it("breaks fallback ties by provider order", () => {
    // Neither label matches the designated "Weekly" exactly, so both fall to
    // the longest-period rule, tie, and the provider's own order decides.
    expect(
      floatingPrimaryWindow(
        usage("zai", [limit("Weekly A", 10), limit("Weekly B", 90)]),
      )?.label,
    ).toBe("Weekly A");
  });

  it("prefers the first tied window with a usable resetAt so number, label, and countdown agree (MIC-310)", () => {
    // No designated label matches; both weekly windows tie at the longest
    // declared period. The first tied window carries no resetAt, the second
    // does — the headline, its identity, and the countdown must all describe
    // the second window, not split across two.
    const items = floatingQuotaItems([
      usage("opencode-go", [
        limit("Weekly A", 43.05),
        limit("Weekly B", 38.19, "2026-10-07T15:25:06.000Z"),
        limit("5-hour", 90, "2026-09-28T14:00:00.000Z"),
      ]),
    ]);

    expect(items[0].percent).toBe(38);
    expect(items[0].windowLabel).toBe("Weekly B");
    expect(items[0].resetAt).toBe("2026-10-07T15:25:06.000Z");
    expect(items[0].primaryReset).toEqual({
      label: "Weekly B",
      resetAt: "2026-10-07T15:25:06.000Z",
    });
  });

  it("keeps the first tied window when it already has the usable resetAt, and ignores unparseable ones", () => {
    // First tied window has a usable resetAt: later ties never displace it.
    expect(
      floatingPrimaryWindow(
        usage("zai", [limit("Weekly A", 10, RESET_AT), limit("Weekly B", 90)]),
      )?.label,
    ).toBe("Weekly A");
    // An unparseable resetAt is not usable: the tie moves to the window
    // that carries a parseable one.
    expect(
      floatingPrimaryWindow(
        usage("zai", [
          limit("Weekly A", 10, "not-a-timestamp"),
          limit("Weekly B", 90, RESET_AT),
        ]),
      )?.label,
    ).toBe("Weekly B");
  });

  it("keeps the designated window for an errored provider with retained windows, not the most depleted one", () => {
    // The runtime retains last-good windows on an error; the floating bar
    // still answers with the provider's designated long-term window, never
    // the most depleted retained one.
    const items = floatingQuotaItems([
      usage(
        "openai-codex",
        [
          limit("5-hour", 97, "2026-09-28T14:00:00.000Z"),
          limit("Weekly", 30, "2026-10-04T18:24:00.000Z"),
        ],
        {
          status: "error",
          health: "error",
          error: "Refresh failed: fixture",
          errorHttpStatus: 429,
        },
      ),
    ]);

    expect(items[0].state).toBe("error");
    expect(items[0].percent).toBe(30);
    expect(items[0].windowLabel).toBe("Weekly");
    expect(items[0].resetAt).toBe("2026-10-04T18:24:00.000Z");
    expect(items[0].primaryReset).toEqual({
      label: "Weekly",
      resetAt: "2026-10-04T18:24:00.000Z",
    });
  });

  it("matches the designated label case-insensitively after trimming", () => {
    expect(
      floatingPrimaryWindow(usage("zai", [limit("5-hour", 90), limit("  weekly  ", 50)]))
        ?.label,
    ).toBe("  weekly  ");
  });

  it("counts down the longest reset when the selected primary has no reset time", () => {
    const items = floatingQuotaItems([
      usage("openai-codex", [
        limit("Weekly", 30),
        limit("5-hour", 90, RESET_AT),
      ]),
    ]);

    // The headline stays on the designated window; only the countdown falls
    // back, because a countdown needs a reset time to count down to.
    expect(items[0]).toMatchObject({
      percent: 30,
      windowLabel: "Weekly",
      resetAt: null,
    });
    expect(items[0].primaryReset).toEqual({ label: "5-hour", resetAt: RESET_AT });
  });

  it("uses the longest-period rule for providers without a designated window", () => {
    const items = floatingQuotaItems([
      usage("future-provider", [limit("5-hour", 90, RESET_AT), limit("Weekly", 15)]),
    ]);

    expect(items[0]).toMatchObject({ percent: 15, windowLabel: "Weekly" });
  });

  it("selects nothing when no window is usable", () => {
    expect(floatingPrimaryWindow(usage("openai-codex", []))).toBeUndefined();
    expect(
      floatingPrimaryWindow(
        usage("openai-codex", [limit("Weekly", Number.NaN), limit("", 12)]),
      ),
    ).toBeUndefined();
  });
});

describe("floating bar geometry", () => {
  it("fits four providers at 520px and caps five at 600px", () => {
    expect(floatingBarWidth(4)).toBe(520);
    expect(floatingBarWidth(5)).toBe(600);
    expect(floatingBarWidth(1)).toBeGreaterThanOrEqual(300);
  });

  it("collapses to a 64px base; the detail card reserves the measured card plus its frame", () => {
    expect(FLOATING_WINDOW_HEIGHT).toBe(64);
    expect(floatingWindowHeight("none")).toBe(64);
    expect(floatingWindowHeight("menu")).toBe(232);
    // Fallback before the first measurement (and in layout-less tests).
    expect(floatingWindowHeight("detail")).toBe(356);
    expect(floatingWindowHeight("detail", 0)).toBe(356);
    // Measured: exact card height + 12px frame, so no card can overflow the
    // window however many quota windows the provider reports.
    expect(floatingWindowHeight("detail", 276)).toBe(352);
    expect(floatingWindowHeight("detail", 320)).toBe(396);
    expect(floatingWindowHeight("detail", 340.6)).toBe(417);
  });

  it("anchors the detail card under its segment and clamps at both bar edges", () => {
    const shell = 520;
    expect(clampPopoverAlign(0, shell, 300)).toBe(0);
    expect(clampPopoverAlign(140, shell, 300)).toBe(140);
    expect(clampPopoverAlign(400, shell, 300)).toBe(220);
    expect(clampPopoverAlign(-5, shell, 300)).toBe(0);
    expect(clampPopoverAlign(400, 0, 300)).toBe(0);
  });

  it("clamps the wide Antigravity card with its real width, not the shared 300px", () => {
    // The clamp must use the card's real width, so the wide card never
    // leaves the window at the right edge.
    expect(clampPopoverAlign(400, 520, ANTIGRAVITY_DETAIL_CARD_WIDTH)).toBe(
      520 - ANTIGRAVITY_DETAIL_CARD_WIDTH,
    );
    expect(clampPopoverAlign(140, 520, ANTIGRAVITY_DETAIL_CARD_WIDTH)).toBe(140);
    // A window narrower than the card keeps the card at 0 (the CSS
    // min(…, 100%) shrinks it and the rows wrap as the fallback).
    expect(clampPopoverAlign(400, 300, ANTIGRAVITY_DETAIL_CARD_WIDTH)).toBe(0);
    expect(clampPopoverAlign(0, 0, ANTIGRAVITY_DETAIL_CARD_WIDTH)).toBe(0);
  });

  it("gives Antigravity the wide card and every other surface the shared 300px", () => {
    expect(DETAIL_CARD_WIDTH).toBe(300);
    expect(ANTIGRAVITY_DETAIL_CARD_WIDTH).toBe(344);
    expect(detailCardWidth("antigravity")).toBe(ANTIGRAVITY_DETAIL_CARD_WIDTH);
    // Account-scoped ids resolve to their base provider.
    expect(detailCardWidth("antigravity:second")).toBe(ANTIGRAVITY_DETAIL_CARD_WIDTH);
    for (const id of [
      "openai-codex",
      "openai-codex:secondary",
      "claude-code",
      "grok",
      "zai",
      "mistral",
      API_WALLETS_DETAIL_ID,
    ]) {
      expect(detailCardWidth(id)).toBe(DETAIL_CARD_WIDTH);
    }
  });

  it("seeds the native floating window with the collapsed geometry", () => {
    const config = JSON.parse(
      readFileSync(
        new URL("../../src-tauri/tauri.conf.json", import.meta.url),
        "utf8",
      ),
    ) as { app: { windows: Array<Record<string, unknown>> } };
    const floating = config.app.windows.find(
      (window) => window.label === "floating-quota",
    );
    expect(floating).toBeDefined();
    expect(floating!.width).toBe(520);
    expect(floating!.height).toBe(64);
    expect(floating!.minHeight).toBe(64);
    expect(floating!.maxHeight).toBe(640);
    expect(floating!.transparent).toBe(true);
    // The webview applies the persisted pin before the bar is ever shown;
    // seeding the native window with false keeps an unpinned bar from
    // flashing always-on-top.
    expect(floating!.alwaysOnTop).toBe(false);
  });
});

describe("resting dock geometry", () => {
  it("rests as a 16px logical strip with 3px meters", () => {
    expect(DOCK_HEIGHT).toBe(16);
    expect(DOCK_METER_HEIGHT).toBe(3);
  });

  it("takes its width from the active bar for every visible-provider count", () => {
    for (const count of [1, 2, 3, 4, 5]) {
      expect(dockMeterRects(count)).toEqual(
        haloMeterRects(floatingBarWidth(count), count),
      );
    }
    // The widths stay bounded: the dock is never wider than the bar it
    // becomes, and never carries an empty tail for hidden providers.
    expect([1, 2, 3, 4, 5].map((count) => floatingBarWidth(count))).toEqual([
      300, 300, 400, 520, 600,
    ]);
  });

  it("keeps the existing fallback width when no provider is visible", () => {
    expect(floatingBarWidth(0)).toBe(300);
    expect(dockMeterRects(0)).toEqual(haloMeterRects(300, 0));
  });

  it("places the five resting meters exactly on the revealed Halo meters", () => {
    // The full production registry reveals at 600 wide, so the dock's offset
    // is zero and the rects must match the bar's own layout math exactly.
    expect(floatingBarWidth(5)).toBe(600);
    const revealed = haloMeterRects(600, 5);
    expect(revealed).toEqual([
      { left: 63, width: 62 },
      { left: 177, width: 62 },
      { left: 291, width: 62 },
      { left: 405, width: 62 },
      { left: 519, width: 62 },
    ]);
    expect(dockMeterRects(5)).toEqual(revealed);
  });

  it("keeps docked meters on the revealed positions when fewer providers show", () => {
    // Two visible providers rest and reveal at 300 wide; the strip's meters
    // ARE the revealed bar's meters, with no width difference to offset.
    expect(floatingBarWidth(2)).toBe(300);
    expect(dockMeterRects(2)).toEqual(haloMeterRects(300, 2));
  });

  it("lays the meter band out with real bar proportions on every production width", () => {
    for (const count of [1, 2, 3, 4, 5]) {
      const width = floatingBarWidth(count);
      const rects = haloMeterRects(width, count);
      // Every meter stays inside its segment and inside the window.
      for (const rect of rects) {
        expect(rect.left).toBeGreaterThan(0);
        expect(rect.left + rect.width).toBeLessThan(width);
        expect(rect.width).toBeGreaterThan(0);
      }
      // Monotonic, evenly stepped segments — the bar's flex rhythm.
      for (let index = 1; index < rects.length; index += 1) {
        expect(rects[index].left).toBeGreaterThan(rects[index - 1].left);
        expect(rects[index].width).toBeCloseTo(rects[0].width, 6);
      }
    }
  });

  it("puts the separators on the revealed bar's segment boundaries", () => {
    // One separator per meter gap, each at the item boundary the revealed
    // bar draws its own divider at (63 − 40 → 23 first item, etc.).
    expect(dockSeparatorLefts(5)).toEqual([137, 251, 365, 479]);
    expect(dockSeparatorLefts(1)).toEqual([]);
  });
});

describe("resting dock use-first flame geometry", () => {
  it("sits 4px left of the winner's meter, centred on the 3px meter", () => {
    // Five providers at 600px: the first meter starts at x=63 (pinned above).
    const flame = dockUseFirstFlameRect(5, 0)!;
    expect(flame).not.toBeNull();
    expect(flame.width).toBe(DOCK_FLAME_SIZE);
    expect(flame.height).toBe(DOCK_FLAME_SIZE);
    expect(DOCK_FLAME_SIZE).toBe(10);
    expect(DOCK_FLAME_METER_GAP).toBe(4);
    // Right edge exactly 4px left of the meter's left edge.
    expect(flame.left + flame.width).toBe(63 - DOCK_FLAME_METER_GAP);
    // Vertically centred on the 3px meter: meter centre y = 6 + 1.5 = 7.5.
    expect(DOCK_METER_TOP + DOCK_METER_HEIGHT / 2).toBe(7.5);
    expect(flame.top).toBe(7.5 - DOCK_FLAME_SIZE / 2);
    expect(flame.top).toBe(2.5);
  });

  it("returns null when the winner index names no meter", () => {
    expect(dockUseFirstFlameRect(3, 3)).toBeNull();
    expect(dockUseFirstFlameRect(3, -1)).toBeNull();
    // providerCount 0 clamps to one degenerate meter exactly like
    // dockMeterRects(0) does; the strip never renders a flame then anyway
    // (no item can be the winner).
    expect(dockUseFirstFlameRect(0, 1)).toBeNull();
  });

  it("never collides with a separator, meter, or wallet dot at any production count", () => {
    // The counts that squeeze the layout: 1 (widest segments), 6 (last
    // full-inset count), 7 and 9 (the smaller 28px inset, 9 also stacks the
    // revealed bar) — each with and without a wallet.
    for (const count of [1, 6, 7, 9]) {
      for (const hasWallet of [false, true]) {
        const width = floatingBarWidth(count, hasWallet);
        const meters = dockMeterRects(count, hasWallet);
        const separators = dockSeparatorLefts(count, hasWallet);
        const dot = dockWalletDotRect(count, hasWallet);
        for (let winner = 0; winner < count; winner += 1) {
          const flame = dockUseFirstFlameRect(count, winner, hasWallet)!;
          expect(flame).not.toBeNull();
          const right = flame.left + flame.width;
          // Inside the strip, horizontally and vertically.
          expect(flame.left).toBeGreaterThanOrEqual(0);
          expect(right).toBeLessThanOrEqual(width);
          expect(flame.top).toBeGreaterThanOrEqual(0);
          expect(flame.top + flame.height).toBeLessThanOrEqual(DOCK_HEIGHT);
          // Right edge exactly 4px left of its own meter.
          expect(right).toBe(meters[winner].left - DOCK_FLAME_METER_GAP);
          // No overlap with any separator (1px wide, y 5–10 vs flame 2.5–12.5).
          for (const sep of separators) {
            expect(right <= sep || flame.left >= sep + 1).toBe(true);
          }
          // No overlap with any other meter (y 6–9 vs flame 2.5–12.5).
          meters.forEach((meter, index) => {
            if (index === winner) return;
            expect(
              right <= meter.left || flame.left >= meter.left + meter.width,
            ).toBe(true);
          });
          // No overlap with the wallet dot (y 6–10 vs flame 2.5–12.5).
          if (dot) {
            expect(
              right <= dot.left || flame.left >= dot.left + dot.width,
            ).toBe(true);
          }
        }
      }
    }
  });
});

describe("API wallet geometry", () => {
  it("adds one fixed 44px slot and one shell gap to the revealed width", () => {
    expect(WALLET_SLOT_WIDTH).toBe(44);
    expect(floatingBarWidth(5)).toBe(600);
    expect(floatingBarWidth(5, true)).toBe(646);
    expect(floatingBarWidth(4, true)).toBe(566);
  });

  it("declares a native max width that covers the widest wallet-aware bar", () => {
    // The floating window's declared maximum is the native size constraint
    // (tauri.conf.json maxWidth). It must cover the widest layout the bar
    // can ever reach — five providers plus the wallet slot — or the native
    // window advertises a maximum narrower than the bar actually draws, and
    // the reveal would be clipped at the window edge. The provider count is
    // the production registry's five, and the wallet adds its own slot.
    const config = JSON.parse(
      readFileSync(
        new URL("../../src-tauri/tauri.conf.json", import.meta.url),
        "utf8",
      ),
    ) as { app: { windows: Array<Record<string, unknown>> } };
    const floating = config.app.windows.find(
      (window) => window.label === "floating-quota",
    );
    expect(floating).toBeDefined();
    const declaredMaxWidth = floating!.maxWidth as number;
    const widestBar = floatingBarWidth(5, true);
    expect(widestBar).toBe(646);
    expect(declaredMaxWidth).toBe(widestBar);
  });

  it("keeps every provider meter exactly where it was at 600px", () => {
    const expected = [
      { left: 63, width: 62 },
      { left: 177, width: 62 },
      { left: 291, width: 62 },
      { left: 405, width: 62 },
      { left: 519, width: 62 },
    ];
    expect(haloMeterRects(600, 5)).toEqual(expected);
    expect(haloMeterRects(646, 5, true)).toEqual(expected);
    expect(haloWalletRect(646, 5)).toEqual({ left: 593, width: 44 });
  });

  it("keeps the resting dock meters on the same revealed positions with a wallet", () => {
    // The wallet's own slot comes out of the shell content, so five
    // providers plus the wallet rest AND reveal at 646px. The resting
    // meters therefore sit on exactly the revealed bar's meters — no
    // width difference, no horizontal offset.
    expect(floatingBarWidth(5, true)).toBe(646);
    expect(dockMeterRects(5, true)).toEqual(haloMeterRects(646, 5, true));
    expect(dockSeparatorLefts(5, true)).toEqual([137, 251, 365, 479]);
    expect(DOCK_HEIGHT).toBe(16);
  });

  it("places the wallet status dot in the revealed bar's own wallet slot", () => {
    // The dot sits in the same slot the revealed bar's wallet occupies, so
    // the two read as one element across the reveal.
    const slot = haloWalletRect(floatingBarWidth(5, true), 5);
    const dot = dockWalletDotRect(5, true)!;
    expect(dot).not.toBeNull();
    expect(dot.width).toBe(DOCK_WALLET_DOT_RADIUS * 2);
    expect(dot.left).toBeCloseTo(
      slot.left + slot.width / 2 - DOCK_WALLET_DOT_RADIUS,
      6,
    );
    // The dot never leaves the window it belongs to.
    expect(dot.left + dot.width).toBeLessThanOrEqual(floatingBarWidth(5, true));
  });

  it("has no wallet dot when the floating bar carries no wallet", () => {
    expect(dockWalletDotRect(5, false)).toBeNull();
    expect(dockWalletDotRect(0, false)).toBeNull();
  });
});

function wallet(extra: Partial<ApiWallet> = {}): ApiWallet {
  return {
    id: "openrouter",
    name: "OpenRouter",
    health: "live",
    checkedAt: CHECKED_AT,
    balances: [{ currency: "USD", amount: 12.5 }],
    ...extra,
  };
}

describe("floating wallet presentation", () => {
  it("maps a live reading to a healthy wallet with two decimals and no status chip", () => {
    const item = floatingWalletItem(wallet());
    expect(item).toMatchObject({
      id: "openrouter",
      name: "OpenRouter",
      state: "healthy",
      checkedAt: CHECKED_AT,
      statusLabel: null,
    });
    expect(item.balances).toEqual([{ currency: "USD", amount: 12.5 }]);
    expect(floatingWalletBalanceText(item)).toBe("USD 12.50");
    // A fresh balance carries no status word: its muted observation stamp
    // already says the reading is current.
    expect(floatingWalletLabel(item)).toBe(
      "OpenRouter API wallet, USD 12.50 remaining",
    );
  });

  it("presents a wallet with monitoring off as paused with its last known balance", () => {
    const item = floatingWalletItem(wallet(), false);
    expect(item.state).toBe("paused");
    expect(item.statusLabel).toBe("Monitoring off");
    // The frozen reading is kept: monitoring off never deletes data.
    expect(item.balances).toEqual([{ currency: "USD", amount: 12.5 }]);
    expect(item.checkedAt).toBe(CHECKED_AT);
    expect(floatingWalletLabel(item)).toBe(
      "OpenRouter API wallet, USD 12.50 remaining, Monitoring off",
    );
  });

  it("resolves monitoring from per-wallet preferences with registry defaults", () => {
    // No preferences: every plain collector is monitored.
    expect(
      floatingWalletItems([wallet(), wallet({ id: "deepseek" })]).map(
        (item) => item.state,
      ),
    ).toEqual(["healthy", "healthy"]);
    // The registered OpenAI placeholder defaults to paused.
    const [openai] = floatingWalletItems([
      wallet({ id: "openai", name: "OpenAI" }),
    ]);
    expect(openai.state).toBe("paused");
    // The passive Perplexity wallet maps binary balance status without
    // inventing a dollar amount or altering the shared notch dot.
    const [perplexityOk, perplexity402] = floatingWalletItems([
      wallet({
        id: "perplexity",
        name: "Perplexity",
        balances: [],
        balanceStatus: "positive_balance",
      }),
      wallet({
        id: "perplexity-402",
        name: "Perplexity",
        balances: [],
        balanceStatus: "payment_required",
      }),
    ]);
    expect(perplexityOk.state).toBe("healthy");
    expect(perplexityOk.balanceStatus).toBe("positive_balance");
    expect(perplexityOk.statusLabel).toBeNull();
    expect(floatingWalletLabel(perplexityOk)).toBe(
      "Perplexity API wallet, Positive balance",
    );
    expect(perplexity402.state).toBe("healthy");
    expect(perplexity402.balanceStatus).toBe("payment_required");
    expect(perplexity402.statusLabel).toBeNull();
    expect(floatingWalletLabel(perplexity402)).toBe(
      "Perplexity API wallet, Payment required",
    );
    // Numeric wallets alone decide the floating bar / notch slot dot.
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet()),
        perplexity402,
      ]),
    ).toBe("healthy");
    // An explicit off flag wins over the live health; an explicit on flag
    // wins over nothing.
    const items = floatingWalletItems(
      [wallet(), wallet({ id: "deepseek", health: "stale" })],
      {
        monitored: { openrouter: false },
        floatingBar: {},
      },
    );
    expect(items[0].state).toBe("paused");
    expect(items[1].state).toBe("stale");
    const reenabled = floatingWalletItems([wallet()], {
      monitored: { openrouter: true },
      floatingBar: {},
    });
    expect(reenabled[0].state).toBe("healthy");
  });

  it("keeps a real zero balance as 0.00", () => {
    const item = floatingWalletItem(
      wallet({ balances: [{ currency: "USD", amount: 0 }] }),
    );
    expect(item.state).toBe("healthy");
    expect(item.balances[0].amount).toBe(0);
    expect(floatingWalletBalanceText(item)).toBe("USD 0.00");
  });

  it.each([undefined, -0.01, Number.NaN, Number.POSITIVE_INFINITY])(
    "never turns an untrustworthy balance (%s) into money",
    (remainingUsd) => {
      const item = floatingWalletItem(
        wallet({ balances: [{ currency: "USD", amount: remainingUsd as number }] }),
      );
      expect(item.state).toBe("unavailable");
      expect(item.balances).toEqual([]);
      expect(floatingWalletBalanceText(item)).toBeNull();
      expect(floatingWalletLabel(item)).toBe(
        "OpenRouter API wallet, balance unavailable, Unavailable",
      );
      expect(floatingWalletLabel(item)).not.toContain("0.00");
    },
  );

  it("keeps a CNY balance in its own currency and never as dollars", () => {
    const item = floatingWalletItem(
      wallet({ balances: [{ currency: "CNY", amount: 110 }] }),
    );
    expect(item.state).toBe("healthy");
    expect(floatingWalletBalanceText(item)).toBe("CNY 110.00");
    expect(floatingWalletBalanceText(item)).not.toContain("$");
  });

  it("keeps several currencies separate and never sums them", () => {
    const item = floatingWalletItem(
      wallet({
        balances: [
          { currency: "USD", amount: 12.5 },
          { currency: "CNY", amount: 110 },
        ],
      }),
    );
    expect(item.balances).toHaveLength(2);
    // A multi-currency wallet has no single readout.
    expect(floatingWalletBalanceText(item)).toBeNull();
    const label = floatingWalletLabel(item);
    expect(label).toContain("USD 12.50");
    expect(label).toContain("CNY 110.00");
    expect(label).not.toContain("122.50");
  });

  it("reads a legacy runtime snapshot without a balances list", () => {
    const item = floatingWalletItem({
      id: "openrouter",
      name: "OpenRouter",
      health: "live",
      checkedAt: CHECKED_AT,
      remainingUsd: 12.5,
    });
    expect(item.balances).toEqual([{ currency: "USD", amount: 12.5 }]);
    expect(floatingWalletBalanceText(item)).toBe("USD 12.50");
  });

  it("never invents a balance from an empty balances list", () => {
    const item = floatingWalletItem(
      wallet({ balances: [], remainingUsd: 12.5 }),
    );
    expect(item.balances).toEqual([]);
    expect(item.state).toBe("unavailable");
  });

  it("keeps every non-live health as its own slot state", () => {
    expect(floatingWalletItem(wallet({ health: "stale" })).statusLabel).toBe(
      "Stale",
    );
    expect(
      floatingWalletItem(wallet({ health: "cooldown" })).statusLabel,
    ).toBe("Cooling down");
    expect(
      floatingWalletItem(
        wallet({ health: "error", errorHttpStatus: 429 }),
      ).statusLabel,
    ).toBe("Rate limited");
    expect(
      floatingWalletItem(wallet({ health: "error" })).statusLabel,
    ).toBe("Refresh failed");
    expect(
      floatingWalletItem(wallet({ health: "unknown" })).state,
    ).toBe("unavailable");
  });

  it("drops an invalid stamp instead of claiming a fresh check", () => {
    const item = floatingWalletItem(wallet({ checkedAt: "not-a-date" }));
    expect(item.checkedAt).toBeNull();
    expect(item.state).toBe("healthy");
  });

  it("carries identity, error details and one item per non-empty id", () => {
    const items = floatingWalletItems([
      wallet({ identity: "key:1234" }),
      wallet({ name: "duplicate" }),
      wallet({ id: "  " }),
      wallet({ id: "openrouter-2", error: "refresh failed", errorCategory: "http" }),
    ]);
    expect(items.map((item) => item.id)).toEqual([
      "openrouter",
      "openrouter-2",
    ]);
    expect(items[0].identity).toBe("key:1234");
    expect(items[1].error).toBe("refresh failed");
    expect(items[1].errorCategory).toBe("http");
  });

  it("states the most consequential state among the wallets it covers", () => {
    expect(floatingWalletSlotState([])).toBeNull();
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "live" })),
      ]),
    ).toBe("healthy");
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "live" })),
        floatingWalletItem(wallet({ id: "deepseek", health: "stale" })),
      ]),
    ).toBe("stale");
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "stale" })),
        floatingWalletItem(wallet({ id: "deepseek", health: "cooldown" })),
      ]),
    ).toBe("cooldown");
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "cooldown" })),
        floatingWalletItem(wallet({ id: "deepseek", health: "error" })),
      ]),
    ).toBe("error");
  });

  it("never lets a muted wallet hide a red error", () => {
    // The slot's dot is one color, so the ranking must follow the dot's own
    // severity: an error outranks an unavailable wallet, not the other way
    // around.
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "unavailable" })),
        floatingWalletItem(wallet({ id: "deepseek", health: "error" })),
      ]),
    ).toBe("error");
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "unavailable" })),
        floatingWalletItem(wallet({ id: "deepseek", health: "stale" })),
      ]),
    ).toBe("stale");
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet({ health: "unavailable" })),
      ]),
    ).toBe("unavailable");
  });

  it("ranks a paused wallet as muted and never as live", () => {
    expect(
      floatingWalletSlotState([floatingWalletItem(wallet(), false)]),
    ).toBe("paused");
    // A paused wallet is muted, so a stale sibling still owns the dot.
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet(), false),
        floatingWalletItem(wallet({ id: "deepseek", health: "stale" }), true),
      ]),
    ).toBe("stale");
    // And a paused slot never claims freshness for a live sibling.
    expect(
      floatingWalletSlotState([
        floatingWalletItem(wallet(), true),
        floatingWalletItem(wallet({ id: "deepseek" }), false),
      ]),
    ).toBe("paused");
  });

  it("speaks every wallet's amount with its own currency", () => {
    expect(floatingWalletSlotLabel([])).toBe(
      "API wallets, no wallet available",
    );
    const label = floatingWalletSlotLabel([
      floatingWalletItem(wallet()),
      floatingWalletItem(
        wallet({
          id: "deepseek",
          name: "DeepSeek",
          balances: [{ currency: "CNY", amount: 110 }],
        }),
      ),
    ]);
    expect(label).toBe(
      "API wallets, OpenRouter USD 12.50 remaining; DeepSeek CNY 110.00 remaining",
    );
    expect(label).not.toContain("122.50");
  });
});

describe("two OpenAI/Codex accounts", () => {
  const PRIMARY = "openai-codex";
  const SECONDARY = "openai-codex:secondary";

  it("render as two distinct segments with their own windows", () => {
    const items = floatingQuotaItems([
      usage(PRIMARY, [limit("Weekly", 44)], { name: "OpenAI / Codex" }),
      usage(SECONDARY, [limit("Weekly", 86)], { name: "OpenAI / Codex" }),
    ]);
    expect(items.map((item) => item.providerId)).toEqual([PRIMARY, SECONDARY]);
    expect(items[0].percent).toBe(44);
    expect(items[1].percent).toBe(86);
  });

  it("read the same designated Codex window as the primary account", () => {
    // The designated long-term window is the provider's, not the account's:
    // the second account resolves "Weekly" exactly like the first one, even
    // when another window declares a longer period.
    const limits = [limit("Weekly", 44), limit("30-day", 10)];
    const primary = floatingPrimaryWindow(
      usage(PRIMARY, limits, { name: "OpenAI / Codex" }),
    );
    const secondary = floatingPrimaryWindow(
      usage(SECONDARY, limits, { name: "OpenAI / Codex" }),
    );
    expect(primary?.label).toBe("Weekly");
    expect(secondary?.label).toBe("Weekly");
    expect(secondary?.usedPercent).toBe(44);
  });

  it("never combine or sum the two accounts' limits", () => {
    const items = floatingQuotaItems([
      usage(PRIMARY, [limit("Weekly", 44)], { name: "OpenAI / Codex" }),
      usage(SECONDARY, [limit("Weekly", 86)], { name: "OpenAI / Codex" }),
    ]);
    const percents = items.map((item) => item.percent);
    expect(percents).toEqual([44, 86]);
    expect(percents).not.toContain(130);
  });

  it("keep the account alias on the item, where the card may name it", () => {
    const items = floatingQuotaItems([
      usage(PRIMARY, [limit("Weekly", 44)], {
        name: "OpenAI / Codex",
        accountAlias: "Personal",
      }),
      usage(SECONDARY, [limit("Weekly", 86)], {
        name: "OpenAI / Codex",
        accountAlias: "Work",
      }),
    ]);
    expect(items[0].accountAlias).toBe("Personal");
    expect(items[1].accountAlias).toBe("Work");
    // The spoken label names the account, so two accounts of one provider
    // are distinguishable without a visible badge on the bar.
    expect(floatingItemLabel(items[0])).toContain("Personal");
    expect(floatingItemLabel(items[1])).toContain("Work");
  });

  it("read a paused account as frozen, never as live", () => {
    const items = floatingQuotaItems([
      usage(PRIMARY, [limit("Weekly", 44)], { name: "OpenAI / Codex" }),
      usage(SECONDARY, [limit("Weekly", 86)], {
        name: "OpenAI / Codex",
        monitoringPaused: true,
      }),
    ]);
    expect(items[0].state).toBe("healthy");
    expect(items[0].statusLabel).toBe("Live");
    expect(items[1].state).toBe("paused");
    expect(items[1].statusLabel).toBe("Monitoring off");
    // The frozen reading is still the account's own last value.
    expect(items[1].percent).toBe(86);
  });

  it("keep one account's failure away from the other account's data", () => {
    const items = floatingQuotaItems([
      usage(PRIMARY, [limit("Weekly", 44)], { name: "OpenAI / Codex" }),
      usage(SECONDARY, [], {
        name: "OpenAI / Codex",
        health: "unavailable",
        status: "error",
        error: "Session expired — sign in again to refresh quotas.",
      }),
    ]);
    expect(items[0].state).toBe("healthy");
    expect(items[0].percent).toBe(44);
    expect(items[1].state).toBe("error");
    expect(items[1].percent).toBeNull();
  });

  it("show an unavailable provider as a bare em dash, not as a failure", () => {
    const items = floatingQuotaItems([
      usage("opencode-go", [], {
        name: "OpenCode Go",
        health: "unavailable",
        status: "error",
        error: "Provider data unavailable",
      }),
    ]);
    // Nothing to flag: the reading is absent, so the segment shows no
    // number — the card states the reason.
    expect(items[0].state).toBe("error");
    expect(items[0].percent).toBeNull();
  });

  it("keep the badge on a failed refresh that retained a reading", () => {
    const items = floatingQuotaItems([
      usage("antigravity", [limit("Gemini Weekly", 69)], {
        name: "Google Antigravity",
        health: "error",
        status: "error",
        error: "Refresh failed: session expired",
      }),
    ]);
    expect(items[0].state).toBe("error");
    expect(items[0].percent).toBe(69);
  });
});

describe("floating detail row label", () => {
  it("names Claude Code's genuine 7-day window Weekly", () => {
    expect(floatingDetailRowLabel("claude-code", "7-day")).toBe("Weekly");
    expect(floatingDetailRowLabel("claude-code", "5-hour")).toBe("5-hour");
  });

  it("leaves every other provider's label untouched", () => {
    for (const id of [
      "opendesign",
      "grok",
      "openai-codex",
      "antigravity",
      "zai",
      "opencode-go",
    ]) {
      expect(floatingDetailRowLabel(id, "7-day"), id).toBe("7-day");
    }
    expect(floatingDetailRowLabel("openai-codex", "Weekly")).toBe("Weekly");
    expect(floatingDetailRowLabel("antigravity", "Gemini Weekly")).toBe(
      "Gemini Weekly",
    );
  });
});

describe("primaryResetTarget Claude Code countdown", () => {
  it("never borrows another window's reset for Claude Code", () => {
    // The weekly window leads at 41.2% but carries no reset of its own; the
    // 5-hour window has one. The countdown must not silently switch to the
    // 5-hour reset while the number and label describe the weekly window.
    const claude = usage(
      "claude-code",
      [limit("5-hour", 24, "2026-11-17T15:00:00.000Z"), limit("7-day", 41.2)],
      { name: "Claude Code" },
    );
    expect(floatingPrimaryWindow(claude)?.label).toBe("7-day");
    expect(primaryResetTarget(claude)).toBeNull();
    // The item carries no countdown either.
    const [item] = floatingQuotaItems([claude]);
    expect(item.windowLabel).toBe("7-day");
    expect(item.primaryReset).toBeNull();
  });

  it("still shows the leading window's own reset when it has one", () => {
    const claude = usage(
      "claude-code",
      [
        limit("5-hour", 24, "2026-11-17T15:00:00.000Z"),
        limit("7-day", 41.2, "2026-11-20T00:00:00.000Z"),
      ],
      { name: "Claude Code" },
    );
    expect(primaryResetTarget(claude)).toEqual({
      label: "7-day",
      resetAt: "2026-11-20T00:00:00.000Z",
    });
  });

  it("keeps the longest-reset fallback for every other provider", () => {
    const codex = usage("openai-codex", [limit("5-hour", 24), limit("Weekly", 41.2, "2026-11-20T00:00:00.000Z")]);
    expect(primaryResetTarget(codex)).toEqual({
      label: "Weekly",
      resetAt: "2026-11-20T00:00:00.000Z",
    });
  });
});

describe("floatingQuotaItems — Claude live freshness rule", () => {
  const NOW = new Date("2026-12-25T12:00:00.000Z");
  const MIN = 60_000;
  const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

  const claudeLiveEntry = (
    ageMinutes: number,
    live: Partial<NonNullable<ProviderUsage["claudeLive"]>> = {},
    extra: Partial<ProviderUsage> = {},
  ): ProviderUsage =>
    usage(
      "claude-code",
      [
        {
          label: "5-hour",
          usedPercent: 23.5,
          resetAt: iso(161 * MIN),
          observedAt: iso(-ageMinutes * MIN),
        },
        {
          label: "7-day",
          usedPercent: 41.2,
          resetAt: iso(76 * 60 * MIN),
          observedAt: iso(-ageMinutes * MIN),
        },
      ],
      {
        name: "Claude Code",
        // The backend health for a reading past fifteen minutes is "stale";
        // the segment must follow the shared helper, not the raw health.
        health: ageMinutes > 15 ? "stale" : "live",
        status: ageMinutes > 15 ? "stale" : "ok",
        dataFreshness: ageMinutes > 15 ? "stale" : "fresh",
        claudeLive: {
          state: "ok",
          source: "server",
          observedAt: iso(-ageMinutes * MIN),
          ...live,
        },
        ...extra,
      },
    );

  it("keeps a healthy idle lane healthy and Recent between its checks", () => {
    const [item] = floatingQuotaItems(
      [claudeLiveEntry(20, { nextCheckAt: iso(10 * MIN) })],
      NOW,
    );
    expect(item.statusLabel).toBe("Recent");
    expect(item.statusClass).toBe("ok");
    expect(item.state).toBe("healthy");
    expect(item.stale).toBe(false);
  });

  it("keeps the segment Live at seven minutes under the eight-minute live age", () => {
    const [item] = floatingQuotaItems(
      [claudeLiveEntry(7, { nextCheckAt: iso(5 * MIN) })],
      NOW,
    );
    expect(item.statusLabel).toBe("Live");
    expect(item.state).toBe("healthy");
    expect(item.stale).toBe(false);
  });

  it("marks a backing-off lane stale with the Last known label", () => {
    const [item] = floatingQuotaItems(
      [claudeLiveEntry(22, { state: "backoff", nextCheckAt: iso(12 * MIN) })],
      NOW,
    );
    expect(item.statusLabel).toBe("Last known");
    expect(item.statusClass).toBe("stale");
    expect(item.state).toBe("stale");
    expect(item.stale).toBe(true);
  });

  it("marks an overdue schedule stale outside a check, but not mid-check", () => {
    const [overdue] = floatingQuotaItems(
      [claudeLiveEntry(20, { nextCheckAt: iso(-5 * MIN) })],
      NOW,
    );
    expect(overdue.statusLabel).toBe("Last known");
    expect(overdue.state).toBe("stale");
    const [checking] = floatingQuotaItems(
      [claudeLiveEntry(20, { state: "checking" })],
      NOW,
    );
    expect(checking.statusLabel).toBe("Recent");
    expect(checking.state).toBe("healthy");
  });
});
