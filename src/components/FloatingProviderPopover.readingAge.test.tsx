// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsage } from "../types";
import type { UseFirstResult } from "../lib/useFirst";
import {
  ANTIGRAVITY_DETAIL_CARD_WIDTH,
  detailCardWidth,
  floatingQuotaItems,
} from "../lib/floatingQuota";
import { popoverCardNote } from "../lib/v03Integration";
import { FloatingProviderPopover } from "./FloatingProviderPopover";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const NOW = new Date("2026-11-17T12:00:00Z");
const MIN = 60_000;
const iso = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN).toISOString();
const inFuture = (minutesAhead: number) =>
  new Date(NOW.getTime() + minutesAhead * MIN).toISOString();

/** A healthy Codex (GPT) reading observed 5 minutes ago. */
const codexPrimary: ProviderUsage = {
  id: "openai-codex",
  name: "Codex",
  health: "live",
  status: "ok",
  checkedAt: iso(5),
  sourceUpdatedAt: iso(5),
  dataFreshness: "fresh",
  limits: [
    { label: "5-hour", usedPercent: 23, resetAt: inFuture(180) },
    { label: "7-day", usedPercent: 41, resetAt: inFuture(4 * 24 * 60) },
  ],
};

/** The second Codex account, attributed, observed 5 minutes ago. */
const codexSecondary: ProviderUsage = {
  ...codexPrimary,
  id: "openai-codex:secondary",
  account: { label: "second" },
  accountAlias: "Second",
};

/** Claude Code with a live block; both windows observed at the same time. */
const claudeEqual: ProviderUsage = {
  id: "claude-code",
  name: "Claude Code",
  health: "live",
  status: "ok",
  checkedAt: iso(2),
  claudeLive: {
    state: "ok",
    source: "server",
    observedAt: iso(2),
    nextCheckAt: inFuture(5),
  },
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: inFuture(180), observedAt: iso(2) },
    { label: "7-day", usedPercent: 41.2, resetAt: inFuture(4 * 24 * 60), observedAt: iso(2) },
  ],
};

/** The same Claude card, but the weekly window was observed longer ago. */
const claudeDifferent: ProviderUsage = {
  ...claudeEqual,
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: inFuture(180), observedAt: iso(2) },
    { label: "7-day", usedPercent: 41.2, resetAt: inFuture(4 * 24 * 60), observedAt: iso(40) },
  ],
};

/** Claude in backoff with an old reading: the card is degraded (last known). */
const claudeDegraded: ProviderUsage = {
  ...claudeEqual,
  checkedAt: iso(40),
  claudeLive: { state: "backoff", source: "server", observedAt: iso(40) },
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: inFuture(180), observedAt: iso(40) },
    { label: "7-day", usedPercent: 41.2, resetAt: inFuture(4 * 24 * 60), observedAt: iso(40) },
  ],
};

/** Claude with a live block whose windows carry no observation time. */
const claudeUndated: ProviderUsage = {
  ...claudeEqual,
  claudeLive: { state: "ok", source: "server" },
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: inFuture(180) },
    { label: "7-day", usedPercent: 41.2, resetAt: inFuture(4 * 24 * 60) },
  ],
};

/** Undated windows, but the live block carries its own observation stamp. */
const claudeLiveStamped: ProviderUsage = {
  ...claudeUndated,
  claudeLive: { state: "ok", source: "server", observedAt: iso(9) },
};

/** Nothing dated anywhere: no window time, no live stamp, no entry stamp. */
const claudeFullyUndated: ProviderUsage = {
  ...claudeUndated,
  checkedAt: "not-a-time",
};

/** Antigravity with its four family windows, observed 3 minutes ago. */
const antigravity: ProviderUsage = {
  id: "antigravity",
  name: "Antigravity",
  health: "live",
  status: "ok",
  checkedAt: iso(3),
  sourceUpdatedAt: iso(3),
  dataFreshness: "fresh",
  limits: [
    { label: "Gemini 3 Pro", usedPercent: 20, resetText: "Resets in 39 min" },
    { label: "Gemini 3 Flash", usedPercent: 10, resetText: "Resets in 39 min" },
    { label: "Claude Sonnet 4.5", usedPercent: 30, resetText: "Resets in 6 days" },
    { label: "GPT-OSS", usedPercent: 5, resetText: "Resets in 6 days" },
  ],
};

/** Mistral, observed 7 minutes ago. */
const mistral: ProviderUsage = {
  id: "mistral",
  name: "Mistral",
  health: "live",
  status: "ok",
  checkedAt: iso(7),
  sourceUpdatedAt: iso(7),
  dataFreshness: "fresh",
  limits: [{ label: "Vibe", usedPercent: 30, resetAt: inFuture(20 * 24 * 60) }],
};

/** A stale OpenDesign reading: retained data observed 45 minutes ago. */
const staleOpenDesign: ProviderUsage = {
  id: "opendesign",
  name: "OpenDesign",
  health: "stale",
  status: "stale",
  checkedAt: iso(45),
  sourceUpdatedAt: iso(45),
  dataFreshness: "stale",
  limits: [{ label: "5-hour", usedPercent: 73, resetText: "Resets in 39 min" }],
};

/** A failed refresh keeping last-good data observed 30 minutes ago. */
const errorOpenDesign: ProviderUsage = {
  id: "opendesign",
  name: "OpenDesign",
  health: "error",
  status: "error",
  error: "Refresh failed: HTTP 500",
  checkedAt: iso(30),
  sourceUpdatedAt: iso(30),
  dataFreshness: "fresh",
  limits: [{ label: "5-hour", usedPercent: 73, resetText: "Resets in 39 min" }],
};

/** No usable time anywhere: an unparseable check stamp, no source stamp. */
const undatedZai: ProviderUsage = {
  id: "zai",
  name: "Z.ai",
  health: "live",
  status: "ok",
  checkedAt: "not-a-time",
  limits: [{ label: "5-hour", usedPercent: 10, resetAt: inFuture(180) }],
};

function card(
  item: ReturnType<typeof floatingQuotaItems>[number],
  note: string | null = null,
  now: Date = NOW,
  useFirst: UseFirstResult | null = null,
) {
  return (
    <FloatingProviderPopover
      item={item}
      pinned={false}
      now={now}
      note={note}
      align={0}
      exiting={false}
      useFirst={useFirst}
      onMouseEnter={() => {}}
      onMouseLeave={() => {}}
      onFocus={() => {}}
      onBlur={() => {}}
    />
  );
}

/** The card's bottom line: the LAST element inside .fq-card. */
function lastLine(view: { container: HTMLElement }): HTMLElement | null {
  const cardEl = view.container.querySelector(".fq-card");
  return cardEl ? (cardEl.lastElementChild as HTMLElement | null) : null;
}

function ageText(view: { container: HTMLElement }): string | null {
  const el = lastLine(view);
  return el && el.textContent?.startsWith("Updated ") ? el.textContent : null;
}

afterEach(cleanup);

describe("reading age line on the floating detail card (v0.8.57)", () => {
  it("ends a GPT card with the age of the shown reading", () => {
    const [item] = floatingQuotaItems([codexPrimary], NOW);
    const view = render(card(item));

    expect(ageText(view)).toBe("Updated 5 min ago");
    const el = lastLine(view);
    expect(el?.className).toBe("fq-popover-note");
    expect(el?.classList.contains("is-degraded")).toBe(false);
    // Plain text, never a live region.
    expect(el?.getAttribute("aria-live")).toBeNull();
    expect(el?.getAttribute("role")).toBeNull();
  });

  it("keeps the age line last on a second GPT account, after the account footer", () => {
    const [item] = floatingQuotaItems([codexSecondary], NOW);
    const view = render(card(item));

    expect(view.container.querySelector(".fq-footer")).not.toBeNull();
    expect(view.container.textContent).toContain("account: second");
    expect(ageText(view)).toBe("Updated 5 min ago");
  });

  it("states one age on a Claude card whose windows share one observation time", () => {
    const [item] = floatingQuotaItems([claudeEqual], NOW);
    expect(item.statusClass).toBe("ok");
    const view = render(card(item));

    expect(ageText(view)).toBe("Updated 2 min ago");
    // One age for the whole card: no per-row ages anywhere else.
    const agos = Array.from(view.container.querySelectorAll("p, span")).filter(
      (el) => /\bag\b|\bago\b/.test(el.textContent ?? "") && el.children.length === 0,
    );
    expect(agos.map((el) => el.textContent)).toEqual(["Updated 2 min ago"]);
    // The old next-check line is gone from this card.
    expect(view.container.textContent).not.toContain("Next check in");
  });

  it("ages a Claude card by the OLDER of its shown windows' times", () => {
    const [item] = floatingQuotaItems([claudeDifferent], NOW);
    const view = render(card(item));

    // The 5-hour window is 2 min old, the weekly 40 min old: one age, the older.
    expect(ageText(view)).toBe("Updated 40 min ago");
    expect(lastLine(view)?.classList.contains("is-degraded")).toBe(false);
  });

  it("wears amber on a degraded Claude card and keeps the state sentence", () => {
    const [item] = floatingQuotaItems([claudeDegraded], NOW);
    expect(item.statusClass).toBe("stale");
    const view = render(card(item));

    const el = lastLine(view);
    expect(el?.textContent).toBe("Updated 40 min ago");
    expect(el?.classList.contains("is-degraded")).toBe(true);
    // The degraded-state sentence stays, in its own amber note above.
    const notes = Array.from(view.container.querySelectorAll(".fq-popover-note"));
    expect(notes.some((n) => n.textContent?.includes("Checks are slowed down for now."))).toBe(true);
    expect(view.container.textContent).not.toContain("Next check in");
  });

  it("falls back to the live block's stamp, then the entry's, when no window carries a time", () => {
    // No window time, but the live block is stamped: the live stamp wins.
    const [liveStamped] = floatingQuotaItems([claudeLiveStamped], NOW);
    const liveView = render(card(liveStamped));
    expect(ageText(liveView)).toBe("Updated 9 min ago");
    cleanup();

    // No window time and no live stamp: the entry's own stamp is the fallback.
    const [entryStamped] = floatingQuotaItems([claudeUndated], NOW);
    const entryView = render(card(entryStamped));
    expect(ageText(entryView)).toBe("Updated 2 min ago");
    cleanup();

    // Nothing dated anywhere: no line, never an invented one.
    const [fullyUndated] = floatingQuotaItems([claudeFullyUndated], NOW);
    const noneView = render(card(fullyUndated));
    expect(ageText(noneView)).toBeNull();
    expect(noneView.container.textContent).not.toContain("Updated ");
  });

  it("keeps the Antigravity card wide (344px) with the age line on one bottom line", () => {
    expect(detailCardWidth("antigravity")).toBe(ANTIGRAVITY_DETAIL_CARD_WIDTH);
    expect(ANTIGRAVITY_DETAIL_CARD_WIDTH).toBe(344);
    const [item] = floatingQuotaItems([antigravity], NOW);
    const view = render(card(item));

    expect(view.container.querySelector(".fq-popover.is-wide")).not.toBeNull();
    const el = lastLine(view);
    expect(el?.textContent).toBe("Updated 3 min ago");
    expect(el?.tagName).toBe("P");
  });

  it("ends a Mistral card with the age line", () => {
    const [item] = floatingQuotaItems([mistral], NOW);
    const view = render(card(item));

    expect(ageText(view)).toBe("Updated 7 min ago");
  });

  it("wears amber on a stale card; the retained-data note keeps its reason without a time", () => {
    const [item] = floatingQuotaItems([staleOpenDesign], NOW);
    expect(item.statusClass).toBe("stale");
    const note = popoverCardNote(staleOpenDesign, NOW);
    expect(note).toBe("Showing retained data");
    const view = render(card(item, note));

    const el = lastLine(view);
    expect(el?.textContent).toBe("Updated 45 min ago");
    expect(el?.classList.contains("is-degraded")).toBe(true);
    // The reason stays; the time is stated once, on the age line only.
    expect(view.container.textContent).toContain("Showing retained data");
    const noteEl = Array.from(view.container.querySelectorAll(".fq-popover-note")).find(
      (n) => n.textContent === "Showing retained data",
    );
    expect(noteEl?.textContent).not.toMatch(/ago|Checked/);
  });

  it("keeps the error and last-good note on an error card; the age line is not amber", () => {
    const [item] = floatingQuotaItems([errorOpenDesign], NOW);
    expect(item.statusClass).toBe("error");
    const note = popoverCardNote(errorOpenDesign, NOW);
    expect(note).toBe("Showing last good data");
    const view = render(card(item, note));

    expect(view.container.querySelector(".fq-popover-error")?.textContent).toContain(
      "Refresh failed: HTTP 500",
    );
    expect(view.container.textContent).toContain("Showing last good data");
    const el = lastLine(view);
    expect(el?.textContent).toBe("Updated 30 min ago");
    expect(el?.classList.contains("is-degraded")).toBe(false);
  });

  it("states no line when no valid time exists, and never invents one", () => {
    const [item] = floatingQuotaItems([undatedZai], NOW);
    const view = render(card(item));

    expect(ageText(view)).toBeNull();
    expect(view.container.textContent).not.toContain("Updated ");
    // The card still renders its reading.
    expect(view.container.textContent).toContain("Z.ai");
  });

  it("keeps counting while the card is open", () => {
    const [item] = floatingQuotaItems([codexPrimary], NOW);
    const view = render(card(item));
    expect(ageText(view)).toBe("Updated 5 min ago");

    view.rerender(card(item, null, new Date(NOW.getTime() + 10 * MIN)));
    expect(ageText(view)).toBe("Updated 15 min ago");

    view.rerender(card(item, null, new Date(NOW.getTime() + 70 * MIN)));
    expect(ageText(view)).toBe("Updated 1 hr ago");
  });

  it("stays the last line when a use-first note is present", () => {
    const [item] = floatingQuotaItems([codexPrimary], NOW);
    const useFirst: UseFirstResult = {
      accountId: "openai-codex",
      poolKey: "openai-codex:weekly",
      usableWeekly: 59,
      weeklyResetAt: inFuture(4 * 24 * 60),
      resetsSoonest: false,
    };
    const view = render(card(item, null, NOW, useFirst));

    expect(view.container.textContent).toContain("Use first.");
    const el = lastLine(view);
    expect(el?.textContent).toBe("Updated 5 min ago");
    // The use-first note sits directly above the age line.
    const cardEl = view.container.querySelector(".fq-card");
    expect(cardEl?.lastElementChild?.previousElementSibling?.textContent).toContain(
      "Use first.",
    );
  });
});
