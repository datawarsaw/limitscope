// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import userEvent from "@testing-library/user-event";
import { FloatingQuotaBar } from "./FloatingQuotaBar";
import type {
  FloatingQuotaItem,
  FloatingWalletItem,
} from "../lib/floatingQuota";
import type { UseFirstResult } from "../lib/useFirst";

const invoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date("2026-09-28T10:00:00.000Z");
const RESET_AT = "2026-09-28T18:24:00.000Z";

function item(extra: Partial<FloatingQuotaItem>): FloatingQuotaItem {
  return {
    providerId: "zai",
    name: "Z.ai",
    state: "healthy",
    percent: 22,
    windowLabel: "Weekly",
    resetAt: RESET_AT,
    windows: [{ label: "Weekly", usedPercent: 22, resetAt: RESET_AT }],
    primaryReset: { label: "Weekly", resetAt: RESET_AT },
    stale: false,
    statusLabel: "Live",
    statusClass: "ok",
    ...extra,
  };
}

const HEALTHY = item({});
const UNAVAILABLE = item({
  providerId: "grok",
  name: "Grok",
  state: "unavailable",
  percent: null,
  windowLabel: null,
  resetAt: null,
  windows: [],
  primaryReset: null,
  statusLabel: "Unknown",
  statusClass: "unknown",
});
const STALE = item({
  providerId: "opencode-go",
  name: "OpenCode Go",
  state: "stale",
  percent: 41,
  windowLabel: "5-hour",
  resetAt: null,
  windows: [{ label: "5-hour", usedPercent: 41, resetAt: null }],
  primaryReset: null,
  statusLabel: "Stale",
  statusClass: "stale",
  stale: true,
});
const ERROR = item({
  providerId: "antigravity",
  name: "Google Antigravity",
  state: "error",
  percent: 12,
  windowLabel: "Weekly",
  resetAt: null,
  windows: [{ label: "Weekly", usedPercent: 12, resetAt: null }],
  primaryReset: null,
  statusLabel: "Refresh failed",
  statusClass: "error",
  error: "refresh failed",
});

/** Two-window provider: the readout window is not the countdown window. */
const TWO_WINDOWS = item({
  providerId: "openai-codex",
  name: "OpenAI / Codex",
  percent: 90,
  usedPercent: 90,
  windowLabel: "5-hour",
  resetAt: "2026-09-28T14:00:00.000Z",
  windows: [
    { label: "5-hour", usedPercent: 90, resetAt: "2026-09-28T14:00:00.000Z" },
    { label: "Weekly", usedPercent: 30, resetAt: "2026-10-04T18:24:00.000Z" },
  ],
  primaryReset: { label: "Weekly", resetAt: "2026-10-04T18:24:00.000Z" },
});

type BarProps = Parameters<typeof FloatingQuotaBar>[0];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function renderBar(overrides: Partial<BarProps> = {}) {
  const props: BarProps = {
    items: [HEALTHY],
    loading: false,
    now: NOW,
    detailId: null,
    pinned: false,
    menuOpen: false,
    alwaysOnTop: true,
    note: null,
    exiting: false,
    onHover: vi.fn(),
    onHoverEnd: vi.fn(),
    onHoverCancel: vi.fn(),
    onOpen: vi.fn(),
    onContextMenu: vi.fn(),
    onDismiss: vi.fn(),
    onOpenMain: vi.fn(),
    onRefresh: vi.fn(),
    onTogglePin: vi.fn(),
    onHide: vi.fn(),
    onDetailCardHeight: vi.fn(),
    ...overrides,
  };
  await act(async () => root.render(<FloatingQuotaBar {...props} />));
  return props;
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
}

describe("FloatingQuotaBar shared detail card", () => {
  it("opens the detail card on click", async () => {
    const props = await renderBar({ items: [HEALTHY, UNAVAILABLE] });
    const provider = container.querySelector<HTMLElement>(
      '[data-provider-id="zai"]',
    );
    expect(provider).not.toBeNull();
    await click(provider!);
    expect(props.onOpen).toHaveBeenCalledWith("zai");
  });

  it("shows the remaining readout on the pinned card", async () => {
    await renderBar({ detailId: "zai", pinned: true, note: "Showing last good data" });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-label")).toBe("Z.ai");
    expect(dialog!.textContent).toContain("Z.ai");
    expect(dialog!.querySelector(".fq-value-num")!.textContent).toBe("78%");
    expect(dialog!.querySelector(".fq-value-unit")!.textContent).toBe(
      "remaining",
    );
    expect(dialog!.querySelector(".fq-meter-primary")).not.toBeNull();
    expect(dialog!.textContent).toContain("Weekly reset in");
    expect(dialog!.textContent).toContain("8h 24m");
    expect(dialog!.textContent).toContain("Showing last good data");
  });

  it("always shows remaining, with the meter filled by remaining capacity", async () => {
    const highUse = item({
      providerId: "openai-codex",
      name: "OpenAI / Codex",
      percent: 95,
      usedPercent: 95,
    });

    await renderBar({ items: [highUse], detailId: highUse.providerId, pinned: true });
    expect(
      container.querySelector('[data-provider-id="openai-codex"]')!
        .getAttribute("aria-label"),
    ).toContain("Critical · 5% remaining");
    const meter = container.querySelector(
      '[role="dialog"] .fq-meter-primary',
    )!;
    expect(meter.getAttribute("aria-valuenow")).toBe("5");
    expect(meter.getAttribute("aria-valuetext")).toBe("5% remaining");
    expect(meter.querySelector(".fq-meter-fill")!.getAttribute("style")).toContain(
      "width: 5%",
    );
    expect(container.querySelector(".fq-value-num")!.textContent).toBe("5%");
    expect(container.querySelector(".fq-value-unit")!.textContent).toBe(
      "remaining",
    );
  });

  it("renders the primary reset line above the meter, then the window inventory", async () => {
    await renderBar({
      items: [TWO_WINDOWS],
      detailId: TWO_WINDOWS.providerId,
      pinned: true,
    });
    const dialog = container.querySelector('[role="dialog"]')!;
    // Primary reset line first, in the approved "label reset in countdown"
    // shape, then every usable window as an inventory row with its own meter.
    expect(dialog.querySelector(".fq-primary-reset")!.textContent).toBe(
      "Weekly reset in 6d 8h",
    );
    const rows = Array.from(dialog.querySelectorAll(".fq-window-row"));
    expect(rows).toHaveLength(2);
    const rowText = rows.map((row) => row.textContent);
    expect(rowText[0]).toBe("5-hour10% remaining · resets in 4h 0m");
    expect(rowText[1]).toBe("Weekly70% remaining · resets in 6d 8h");
    expect(dialog.querySelectorAll(".fq-meter-row")).toHaveLength(2);
    // Row meters carry the semantic level of their own window.
    expect(
      rows[1].querySelector(".fq-meter-row")!.getAttribute("data-quota"),
    ).toBe("good");
  });

  it("keeps the account identity on a muted bottom line", async () => {
    const attributed = item({ accountLabel: "key ··3456" });
    await renderBar({
      items: [attributed],
      detailId: attributed.providerId,
      pinned: true,
    });
    const footer = container.querySelector(".fq-footer")!;
    expect(footer).not.toBeNull();
    const account = footer.querySelector(".fq-popover-account")!;
    expect(account).not.toBeNull();
    expect(account.textContent).toBe("account: key ··3456");
    const dialog = container.querySelector('[role="dialog"]')!;
    // Muted and last: the card closes on the account line.
    expect(footer.nextElementSibling).toBeNull();
    expect(dialog.textContent).not.toContain("· account");
  });

  it("renders the identical card for hover preview and pinned click", async () => {
    const full = { ...TWO_WINDOWS, accountLabel: "key ··3456" };
    await renderBar({
      items: [full],
      detailId: full.providerId,
      pinned: false,
      note: "Showing last good data",
    });
    const hoverCard = container.querySelector(".fq-popover")!.outerHTML;
    await renderBar({
      items: [full],
      detailId: full.providerId,
      pinned: true,
      note: "Showing last good data",
    });
    const pinnedCard = container.querySelector(".fq-popover")!.outerHTML;
    // Same component: same markup, data, meters, reset line, note, and
    // account footer — no separate quick-view variant.
    expect(hoverCard).toBe(pinnedCard);
    expect(hoverCard).toContain('role="dialog"');
    expect(hoverCard).not.toContain(">Open</button>");
    expect(hoverCard).toContain("account: key ··3456");
    expect(hoverCard).toContain("Weekly reset in <strong>6d 8h</strong>");
    expect(hoverCard).toContain("Showing last good data");
  });

  it("renders no Open action on the hover preview", async () => {
    await renderBar({ detailId: "zai", pinned: false });
    const dialog = container.querySelector('[role="dialog"]')!;
    const buttons = container.querySelectorAll('[role="dialog"] button');
    expect(buttons).toHaveLength(0);
    expect(dialog.textContent).not.toContain("Open");
  });

  it("removes the Open shortcut from every provider popover", async () => {
    const providers = [
      HEALTHY,
      item({ providerId: "grok", name: "Grok" }),
      item({ providerId: "opendesign", name: "OpenDesign" }),
    ];
    for (const provider of providers) {
      await renderBar({
        items: [provider],
        detailId: provider.providerId,
        pinned: true,
      });
      const dialog = container.querySelector('[role="dialog"]')!;
      const labels = Array.from(dialog.querySelectorAll("button")).map(
        (button) => button.textContent,
      );
      expect(labels).not.toContain("Open");
      expect(dialog.querySelector(".fq-actions")).toBeNull();
    }
  });

  it("keeps OpenDesign's manual refresh control in its popover", async () => {
    const openDesign = item({ providerId: "opendesign", name: "OpenDesign" });
    await renderBar({
      items: [openDesign],
      detailId: "opendesign",
      pinned: true,
    });
    const refresh = container.querySelector<HTMLButtonElement>(
      '[role="dialog"] .opendesign-refresh',
    );
    expect(refresh).not.toBeNull();
    expect(refresh!.getAttribute("aria-label")).toBe("Refresh OpenDesign usage");
  });

  it("no longer duplicates the menu commands in the detail card", async () => {
    await renderBar({ detailId: "zai", pinned: true });
    const text = container.querySelector('[role="dialog"]')!.textContent;
    expect(text).not.toContain("Refresh");
    expect(text).not.toContain("Pin");
    expect(text).not.toContain("Unpin");
    expect(text).not.toContain("Hide");
  });

  it("reports the measured card height and clears it when the card closes", async () => {
    const onDetailCardHeight = vi.fn();
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        height: 320,
        width: 300,
        top: 0,
        left: 0,
        bottom: 320,
        right: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    try {
      await renderBar({ detailId: "zai", pinned: true, onDetailCardHeight });
      // The window reserves exactly the rendered card, so no provider's card
      // can overflow — the overflow that scrolled the pill away.
      expect(onDetailCardHeight).toHaveBeenCalledWith(320);
      await renderBar({ detailId: null, pinned: false, onDetailCardHeight });
      expect(onDetailCardHeight).toHaveBeenCalledWith(null);
    } finally {
      rect.mockRestore();
    }
  });

  it("keeps the pill and the card composed in the same window on click", async () => {
    await renderBar({ items: [HEALTHY, UNAVAILABLE], detailId: "zai", pinned: true });
    const shell = container.querySelector(".fq-shell")!;
    const card = container.querySelector(".fq-popover")!;
    expect(shell).not.toBeNull();
    expect(card).not.toBeNull();
    // The card renders below the pill in the same document — a clicked
    // provider never swaps the bar for a detail-only surface.
    expect(
      card.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
  });

  it("moves the active selector with the detail and rests when closed", async () => {
    const props = await renderBar({ items: [HEALTHY, UNAVAILABLE], detailId: "zai" });
    // The selector lands first and fades in on the next tick — it appears
    // where it stops, never sweeping in from a stale position.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const selector = container.querySelector<HTMLElement>(".fq-active")!;
    expect(selector).not.toBeNull();
    expect(selector.getAttribute("data-on")).toBe("true");
    expect(selector.getAttribute("aria-hidden")).toBe("true");

    await renderBar({ ...props, detailId: null });
    expect(container.querySelector(".fq-active")!.getAttribute("data-on")).toBe(
      "false",
    );
  });

  it("re-keys the card body per provider so a switch can crossfade", async () => {
    const props = await renderBar({ items: [HEALTHY, STALE], detailId: "zai" });
    const first = container.querySelector(".fq-card");
    expect(first).not.toBeNull();

    await renderBar({ ...props, detailId: "opencode-go" });
    expect(container.querySelector(".fq-card")).not.toBe(first);
  });

  it("flags the closing card so it fades out without taking input", async () => {
    await renderBar({ detailId: "zai", exiting: true });
    const card = container.querySelector(".fq-popover")!;
    expect(card.className).toContain("is-exiting");

    await renderBar({ detailId: "zai", exiting: false });
    expect(container.querySelector(".fq-popover")!.className).not.toContain(
      "is-exiting",
    );
  });

  it("widens only Antigravity's card so its family rows read on one line", async () => {
    const antigravity = item({
      providerId: "antigravity",
      name: "Google Antigravity",
      windows: [
        { label: "Gemini Weekly", usedPercent: 50, resetAt: RESET_AT },
        { label: "Gemini", usedPercent: 30, resetAt: RESET_AT },
        { label: "Claude Weekly", usedPercent: 60, resetAt: RESET_AT },
        { label: "Claude", usedPercent: 20, resetAt: RESET_AT },
      ],
    });
    const props = await renderBar({
      items: [HEALTHY, antigravity],
      detailId: "antigravity",
    });
    // The wide card carries the is-wide class that floating.css sizes at
    // min(344px, 100%) with one-line quota rows.
    expect(container.querySelector(".fq-popover")!.className).toContain(
      "is-wide",
    );

    // Switching to a 300px card drops the class in the same commit, so the
    // alignment clamp (which uses the real width) never leaves a wide card
    // hanging off the right edge mid-switch.
    await renderBar({ ...props, detailId: "zai" });
    expect(container.querySelector(".fq-popover")!.className).not.toContain(
      "is-wide",
    );

    // …and back again.
    await renderBar({ ...props, detailId: "antigravity" });
    expect(container.querySelector(".fq-popover")!.className).toContain(
      "is-wide",
    );
  });

  it("use-first note tails follow resetsSoonest, usable and reset-time rules", async () => {
    const antigravity = item({
      providerId: "antigravity",
      name: "Google Antigravity",
      windows: [
        { label: "Gemini Weekly", usedPercent: 50, resetAt: RESET_AT },
        { label: "Gemini", usedPercent: 30, resetAt: RESET_AT },
        { label: "Claude Weekly", usedPercent: 60, resetAt: RESET_AT },
        { label: "Claude", usedPercent: 20, resetAt: RESET_AT },
      ],
    });
    const winner = (extra: Partial<UseFirstResult>): UseFirstResult => ({
      accountId: "antigravity",
      poolKey: "antigravity:gemini",
      usableWeekly: 48,
      weeklyResetAt: RESET_AT,
      resetsSoonest: true,
      ...extra,
    });
    const noteText = () =>
      container.querySelector(".fq-use-first-note")?.textContent ?? null;

    // Family card, resetsSoonest + usable >= 15: "Resets soonest." tail.
    await renderBar({
      items: [antigravity],
      detailId: "antigravity",
      useFirst: winner({ familyName: "Gemini" }),
    });
    expect(noteText()).toBe("Use first with Gemini models. Resets soonest.");

    // Family card, usable < 15 with reset time: "Finish the last N%." tail.
    await renderBar({
      items: [antigravity],
      detailId: "antigravity",
      useFirst: winner({ familyName: "Gemini", usableWeekly: 14, resetsSoonest: false }),
    });
    expect(noteText()).toBe("Use first with Gemini models. Finish the last 14%.");

    // The Claude family variant.
    await renderBar({
      items: [antigravity],
      detailId: "antigravity",
      useFirst: winner({
        poolKey: "antigravity:claude",
        familyName: "Claude",
        usableWeekly: 14,
        resetsSoonest: false,
      }),
    });
    expect(noteText()).toBe("Use first with Claude models. Finish the last 14%.");

    // Family card, usable >= 15 but resetsSoonest false: no tail.
    await renderBar({
      items: [antigravity],
      detailId: "antigravity",
      useFirst: winner({ familyName: "Gemini", resetsSoonest: false }),
    });
    expect(noteText()).toBe("Use first with Gemini models.");

    // Family card, usable < 15 but no reset time: no tail.
    await renderBar({
      items: [antigravity],
      detailId: "antigravity",
      useFirst: winner({ familyName: "Gemini", usableWeekly: 14, weeklyResetAt: null, resetsSoonest: false }),
    });
    expect(noteText()).toBe("Use first with Gemini models.");

    // Non-family card, resetsSoonest + usable >= 15: full text.
    await renderBar({
      items: [HEALTHY],
      detailId: "zai",
      useFirst: {
        accountId: "zai",
        poolKey: "openai-codex:secondary",
        usableWeekly: 48,
        weeklyResetAt: RESET_AT,
        resetsSoonest: true,
      },
    });
    expect(noteText()).toBe("Use first. Resets soonest with plenty left.");

    // Non-family card, usable < 15 with reset time: full text.
    await renderBar({
      items: [HEALTHY],
      detailId: "zai",
      useFirst: {
        accountId: "zai",
        poolKey: "openai-codex:secondary",
        usableWeekly: 14,
        weeklyResetAt: RESET_AT,
        resetsSoonest: false,
      },
    });
    expect(noteText()).toBe("Use first. Finish the last 14% before it resets.");

    // Non-family card, usable >= 15 but resetsSoonest false: no tail.
    await renderBar({
      items: [HEALTHY],
      detailId: "zai",
      useFirst: {
        accountId: "zai",
        poolKey: "openai-codex:secondary",
        usableWeekly: 48,
        weeklyResetAt: RESET_AT,
        resetsSoonest: false,
      },
    });
    expect(noteText()).toBe("Use first.");

    // Non-family card, usable < 15 but no reset time: no tail.
    await renderBar({
      items: [HEALTHY],
      detailId: "zai",
      useFirst: {
        accountId: "zai",
        poolKey: "openai-codex:secondary",
        usableWeekly: 14,
        weeklyResetAt: null,
        resetsSoonest: false,
      },
    });
    expect(noteText()).toBe("Use first.");
  });
});

describe("FloatingQuotaBar provider switch color", () => {
  const CRITICAL = item({
    providerId: "antigravity",
    name: "Google Antigravity",
    percent: 100,
    usedPercent: 100,
    windows: [{ label: "Weekly", usedPercent: 100, resetAt: RESET_AT }],
  });

  it("paints the incoming provider's band on the first render of a rapid switch", async () => {
    const props = await renderBar({
      items: [HEALTHY, CRITICAL],
      detailId: "zai",
    });
    const popover = container.querySelector(".fq-popover")!;
    const firstCard = container.querySelector(".fq-card")!;
    expect(firstCard.getAttribute("data-quota")).toBe("good");

    await renderBar({ ...props, detailId: "antigravity" });

    const switchedPopover = container.querySelector(".fq-popover")!;
    const switchedCard = container.querySelector(".fq-card")!;
    // The popover root survives the switch; a color transition on it would
    // still be easing the outgoing provider's band while the new card paints.
    expect(switchedPopover).toBe(popover);
    expect(switchedPopover.hasAttribute("data-quota")).toBe(false);
    // The re-keyed card carries the new level, so its first rendered frame
    // is already the incoming provider's color.
    expect(switchedCard).not.toBe(firstCard);
    expect(switchedCard.getAttribute("data-quota")).toBe("critical");
    expect(
      switchedCard
        .querySelector(".fq-meter-primary .fq-meter-fill")!
        .getAttribute("style"),
    ).toContain("width: 0%");
  });

  it("keeps the same card, and so its color transition, when one provider's quota changes", async () => {
    const props = await renderBar({
      items: [HEALTHY],
      detailId: "zai",
      pinned: true,
    });
    const card = container.querySelector(".fq-card")!;
    expect(card.getAttribute("data-quota")).toBe("good");

    await renderBar({
      ...props,
      items: [item({ percent: 95, usedPercent: 95 })],
    });

    const updated = container.querySelector(".fq-card")!;
    // Same element: the card's own registered --fq-quota transition eases
    // this band change. A remount here would break that smooth update.
    expect(updated).toBe(card);
    expect(updated.getAttribute("data-quota")).toBe("critical");
  });
});

function wallet(extra: Partial<FloatingWalletItem> = {}): FloatingWalletItem {
  return {
    id: "openrouter",
    name: "OpenRouter",
    state: "healthy",
    balances: [{ currency: "USD", amount: 12.5 }],
    checkedAt: "2026-09-28T09:55:00.000Z",
    statusLabel: "Live",
    ...extra,
  };
}

describe("FloatingQuotaBar wallet slot", () => {
  it("reserves the provider space before a visible wallet when all tools are off", async () => {
    await renderBar({ items: [], wallets: [wallet()], allToolsOff: true, loading: true });
    const empty = container.querySelector(".fq-shell .fq-empty")!;
    expect(empty.textContent).toBe("All tools off");
    expect(empty.nextElementSibling?.getAttribute("data-wallet-id")).toBe("api-wallets");
  });

  it("renders the wallet after every provider as one fixed slot", async () => {
    await renderBar({ items: [HEALTHY, UNAVAILABLE], wallets: [wallet()] });
    const shell = container.querySelector(".fq-shell")!;
    const order = Array.from(
      shell.querySelectorAll("[data-provider-id], [data-wallet-id]"),
    ).map((element) =>
      element.hasAttribute("data-wallet-id")
        ? element.getAttribute("data-wallet-id")
        : element.getAttribute("data-provider-id"),
    );
    expect(order).toEqual(["zai", "grok", "api-wallets"]);
    const slot = container.querySelector<HTMLElement>(
      '[data-wallet-id="api-wallets"]',
    )!;
    expect(slot.className).toContain("fq-wallet");
    expect(slot.textContent).toBe("");
  });

  it("keeps one slot for several wallets, never one segment per wallet", async () => {
    await renderBar({
      wallets: [
        wallet(),
        wallet({
          id: "deepseek",
          name: "DeepSeek",
          balances: [{ currency: "CNY", amount: 110 }],
        }),
      ],
    });
    expect(container.querySelectorAll("[data-wallet-id]")).toHaveLength(1);
  });

  it("opens the shared wallet card through the shared detail slot", async () => {
    await renderBar({ wallets: [wallet()], detailId: "api-wallets" });
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("data-wallet")).toBe("api-wallets");
    expect(dialog!.textContent).toContain("OpenRouter");
    expect(dialog!.textContent).toContain("USD 12.50");
  });

  it("keeps one detail card at a time when a provider is open", async () => {
    await renderBar({
      items: [HEALTHY],
      wallets: [wallet()],
      detailId: "zai",
    });
    const dialogs = container.querySelectorAll('[role="dialog"]');
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].getAttribute("data-provider")).toBe("zai");
    expect(container.querySelector(".fq-wallet-popover")).toBeNull();

    await renderBar({
      items: [HEALTHY],
      wallets: [wallet()],
      detailId: "api-wallets",
    });
    const walletDialogs = container.querySelectorAll('[role="dialog"]');
    expect(walletDialogs).toHaveLength(1);
    expect(walletDialogs[0].getAttribute("data-wallet")).toBe("api-wallets");
    expect(container.querySelector(".fq-wallet-popover")).not.toBeNull();
  });

  it("routes the wallet card's Refresh to the wallet action only", async () => {
    const props = await renderBar({
      // A stale wallet is the state a manual read can actually help.
      wallets: [wallet({ state: "stale", statusLabel: "Stale" })],
      detailId: "api-wallets",
      onRefreshWallet: vi.fn(),
    });
    const refresh = container.querySelector<HTMLButtonElement>(
      ".fq-wallet-refresh",
    )!;
    expect(refresh.disabled).toBe(false);
    await click(refresh);
    expect(props.onRefreshWallet).toHaveBeenCalledTimes(1);
    expect(props.onRefresh).not.toHaveBeenCalled();
  });

  it("hides the wallet Refresh while the runtime's data is fresh", async () => {
    await renderBar({
      wallets: [wallet()],
      detailId: "api-wallets",
      onRefreshWallet: vi.fn(),
    });
    expect(container.querySelector(".fq-wallet-refresh")).toBeNull();
  });

  it("hides the wallet Refresh when no handler can acquire data", async () => {
    await renderBar({
      wallets: [wallet({ state: "stale", statusLabel: "Stale" })],
      detailId: "api-wallets",
    });
    expect(container.querySelector(".fq-wallet-refresh")).toBeNull();
  });

  it("marks only the wallet slot busy while a wallet refresh runs", async () => {
    await renderBar({
      wallets: [wallet()],
      detailId: "api-wallets",
      walletBusy: true,
      // An in-flight read implies a live handler: the control stays mounted
      // for the duration of that read.
      onRefreshWallet: vi.fn(),
    });
    const slot = container.querySelector('[data-wallet-id="api-wallets"]')!;
    expect(slot.getAttribute("aria-busy")).toBe("true");
    expect(slot.className).toContain("is-refreshing");
    expect(
      container.querySelector<HTMLButtonElement>(".fq-wallet-refresh")!
        .disabled,
    ).toBe(true);
  });

  it("renders a wallet-only bar without the empty state", async () => {
    await renderBar({ items: [], wallets: [wallet()] });
    expect(container.querySelector(".fq-empty")).toBeNull();
    expect(
      container.querySelector('[data-wallet-id="api-wallets"]'),
    ).not.toBeNull();
  });
});

describe("Grok detail card Grok Bot section", () => {
  /** Grok Weekly credits stay the primary quota; the Bot read is separate. */
  const GROK = item({
    providerId: "grok",
    name: "Grok",
    percent: 22,
    windowLabel: "Weekly credits",
    resetAt: RESET_AT,
    windows: [{ label: "On-demand", usedPercent: 9, resetAt: RESET_AT }],
    primaryReset: { label: "Weekly credits", resetAt: RESET_AT },
  });

  it("shows the runtime's Grok Bot observation, like the main dashboard does", async () => {
    // The runtime's passive observation rides the floating item, so the
    // floating card shows the same pool the main app renders — with no
    // manual read needed.
    const withObservation = item({
      providerId: "grok",
      name: "Grok",
      percent: 22,
      windowLabel: "Weekly credits",
      resetAt: RESET_AT,
      windows: [{ label: "On-demand", usedPercent: 9, resetAt: RESET_AT }],
      primaryReset: { label: "Weekly credits", resetAt: RESET_AT },
      grokBot: { planName: "X Premium+", usedPercent: 17.66 },
    });

    await renderBar({ items: [withObservation], detailId: "grok", pinned: true });
    const dialog = container.querySelector('[role="dialog"]')!;
    // The same plan label the main dashboard's Grok Bot panel shows.
    expect(dialog.querySelector(".fq-grokbot-label")!.textContent).toBe(
      "Grok Bot · X Premium+",
    );
    // 17.66% used is 82% remaining on the floating surface's perspective.
    expect(dialog.querySelector(".fq-grokbot-line")!.textContent).toContain(
      "82% remaining",
    );
    // No manual read was needed, so the guidance is absent.
    expect(dialog.querySelector(".fq-grokbot-status")).toBeNull();
    expect(dialog.textContent).not.toContain("No Grok Bot data yet");
    // The automatically maintained pool needs no explicit manual read.
    expect(dialog.querySelector(".fq-grokbot-refresh")).toBeNull();
  });

  it("adds a Grok Bot section below the quota windows, with no Open action", async () => {
    await renderBar({ items: [GROK], detailId: "grok", pinned: true });
    const dialog = container.querySelector('[role="dialog"]')!;
    const windows = dialog.querySelector(".fq-windows")!;
    const grokbot = dialog.querySelector(".fq-grokbot")!;
    expect(grokbot).not.toBeNull();
    expect(
      grokbot.compareDocumentPosition(windows) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    // The manual Refresh above is the section's only action; the card no
    // longer ends with a command footer.
    expect(dialog.querySelector(".fq-actions")).toBeNull();
    expect(dialog.textContent).not.toContain("Open");
  });

  it("keeps Grok Weekly credits as the untouched primary quota", async () => {
    await renderBar({ items: [GROK], detailId: "grok", pinned: true });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector(".fq-value-num")!.textContent).toBe("78%");
    expect(dialog.querySelector(".fq-primary-reset")!.textContent).toBe(
      "Weekly credits reset in 8h 24m",
    );
    const rows = Array.from(dialog.querySelectorAll(".fq-window-row"));
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toBe("On-demand91% remaining · resets in 8h 24m");
    // The section carries its own meter, separate from the window meters.
    expect(dialog.querySelectorAll(".fq-meter-row")).toHaveLength(1);
  });

  it("renders the Grok Bot section for Grok only — other providers are untouched", async () => {
    await renderBar({ items: [HEALTHY, UNAVAILABLE], detailId: "zai", pinned: true });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector(".fq-grokbot")).toBeNull();
    // The non-Grok card carries no command action at all.
    const buttons = dialog.querySelectorAll("button");
    expect(buttons).toHaveLength(0);
    expect(dialog.textContent).not.toContain("Open");
    expect(dialog.textContent).not.toContain("Grok Bot");
  });

  it("still reports the measured card height with the section present", async () => {
    const onDetailCardHeight = vi.fn();
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        height: 360,
        width: 300,
        top: 0,
        left: 0,
        bottom: 360,
        right: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    try {
      await renderBar({ items: [GROK], detailId: "grok", pinned: true, onDetailCardHeight });
      expect(onDetailCardHeight).toHaveBeenCalledWith(360);
    } finally {
      rect.mockRestore();
    }
  });
});

describe("Grok Bot refresh keeps the card open", () => {
  const GROK = item({
    providerId: "grok",
    name: "Grok",
    percent: 22,
    windowLabel: "Weekly credits",
    resetAt: RESET_AT,
    windows: [{ label: "On-demand", usedPercent: 9, resetAt: RESET_AT }],
    primaryReset: { label: "Weekly credits", resetAt: RESET_AT },
  });

  const OK = {
    status: "ok",
    observedAt: "2026-10-08T15:30:00Z",
    usedPercent: 73,
    resetText: "Resets in 3 days",
  };

  beforeEach(() => {
    invoke.mockReset();
  });

  function refreshButton() {
    const button = container.querySelector<HTMLButtonElement>(".fq-grokbot-refresh");
    expect(button).not.toBeNull();
    return button!;
  }

  it("closes an unpinned card when focus actually leaves Refresh", async () => {
    const onHoverEnd = vi.fn();
    await renderBar({ items: [GROK], detailId: "grok", pinned: false, onHoverEnd });
    const button = refreshButton();
    button.focus();
    onHoverEnd.mockClear();
    await act(async () => {
      button.blur();
    });
    expect(onHoverEnd).toHaveBeenCalled();
  });

  it("keeps an unpinned card open through a pending and a resolved refresh", async () => {
    let resolveInvoke: (value: unknown) => void = () => {};
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    const onHoverEnd = vi.fn();
    await renderBar({ items: [GROK], detailId: "grok", pinned: false, onHoverEnd });
    const button = refreshButton();
    onHoverEnd.mockClear();
    button.focus();
    const user = userEvent.setup();
    await act(async () => {
      await user.keyboard("{Enter}");
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(button);
    expect(onHoverEnd).not.toHaveBeenCalled();
    expect(container.querySelector(".fq-popover")).not.toBeNull();

    await act(async () => {
      resolveInvoke(OK);
      await Promise.resolve();
    });
    expect(onHoverEnd).not.toHaveBeenCalled();
    expect(container.querySelector(".fq-popover")).not.toBeNull();
    expect(document.activeElement).toBe(button);
    expect(container.querySelector(".fq-grokbot-line")!.textContent).toContain("27% remaining");
  });

  it("refreshes a pinned card from the keyboard without dismissing it", async () => {
    invoke.mockResolvedValueOnce(OK);
    const onHoverEnd = vi.fn();
    await renderBar({ items: [GROK], detailId: "grok", pinned: true, onHoverEnd });
    const button = refreshButton();
    onHoverEnd.mockClear();
    button.focus();
    const user = userEvent.setup();
    await act(async () => {
      await user.keyboard("{Enter}");
    });
    expect(invoke).toHaveBeenCalledWith("refresh_grok_bot_usage");
    expect(onHoverEnd).not.toHaveBeenCalled();
    expect(container.querySelector(".fq-popover")).not.toBeNull();
    expect(container.querySelector(".fq-grokbot-line")!.textContent).toContain("27% remaining");
  });
});

describe("FloatingQuotaBar right-click menu", () => {
  it("dismisses on an outside left press and browser blur, but not inside or right press", async () => {
    const props = await renderBar({ menuOpen: true });
    await act(async () => {
      container.querySelector(".fq-menu button")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    });
    expect(props.onDismiss).not.toHaveBeenCalled();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      window.dispatchEvent(new Event("blur"));
    });
    expect(props.onDismiss).toHaveBeenCalledTimes(2);
  });

  it("prevents the native WebView menu on overlays and opens provider menus once", async () => {
    const props = await renderBar({ menuOpen: true });
    const overlayEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => container.querySelector(".fq-menu button")!.dispatchEvent(overlayEvent));
    expect(overlayEvent.defaultPrevented).toBe(true);
    expect(props.onContextMenu).not.toHaveBeenCalled();
    await act(async () => container.querySelector(".fq-item")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    ));
    expect(props.onContextMenu).toHaveBeenCalledTimes(1);
  });

  it("keeps the four menu commands", async () => {
    await renderBar({ menuOpen: true });
    const menu = container.querySelector('[role="group"]');
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll("button")).map(
      (button) => button.textContent,
    );
    expect(labels).toEqual([
      "Refresh",
      "Open main window",
      "Always on top",
      "Hide floating bar",
    ]);
  });

  it("keeps the menu callbacks", async () => {
    const props = await renderBar({ menuOpen: true });
    const menu = container.querySelector('[role="group"]')!;
    const [refresh, openMain, alwaysOnTop, hide] = menu.querySelectorAll(
      "button",
    );
    await click(refresh);
    await click(openMain);
    await click(alwaysOnTop);
    await click(hide);
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(props.onOpenMain).toHaveBeenCalledTimes(1);
    expect(props.onTogglePin).toHaveBeenCalledTimes(1);
    expect(props.onDismiss).toHaveBeenCalledTimes(2);
    expect(props.onHide).toHaveBeenCalledTimes(1);
  });

  it("marks always on top as a pressed toggle, not a menu checkbox", async () => {
    await renderBar({ menuOpen: true, alwaysOnTop: true });
    const toggle = Array.from(
      container.querySelectorAll('[role="group"] button'),
    ).find((button) => button.textContent === "Always on top");
    expect(toggle).toBeDefined();
    expect(toggle!.getAttribute("aria-pressed")).toBe("true");
    expect(toggle!.getAttribute("role")).toBeNull();
  });

  it("gains only the dock action while the dock feature is active", async () => {
    const props = await renderBar({ menuOpen: true, onDockToggle: vi.fn() });
    const menu = container.querySelector('[role="group"]')!;
    const labels = Array.from(menu.querySelectorAll("button")).map(
      (button) => button.textContent,
    );
    // Inserted before Hide; the four production commands stay untouched.
    expect(labels).toEqual([
      "Refresh",
      "Open main window",
      "Always on top",
      "Dock to top edge",
      "Hide floating bar",
    ]);

    await click(
      Array.from(menu.querySelectorAll("button")).find(
        (button) => button.textContent === "Dock to top edge",
      )!,
    );
    expect(props.onDockToggle).toHaveBeenCalledTimes(1);
    expect(props.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("labels the dock action as undock while docked", async () => {
    await renderBar({ menuOpen: true, onDockToggle: vi.fn(), docked: true });
    const labels = Array.from(
      container.querySelectorAll('[role="group"] button'),
    ).map((button) => button.textContent);
    expect(labels).toContain("Undock from top edge");
    expect(labels).not.toContain("Dock to top edge");
  });
});

describe("FloatingQuotaBar drag surface", () => {
  it("exposes the root, shell, and grip as drag regions", async () => {
    await renderBar({ items: [HEALTHY] });
    expect(
      container.querySelector(".fq-root")!.hasAttribute("data-tauri-drag-region"),
    ).toBe(true);
    expect(
      container.querySelector(".fq-shell")!.hasAttribute("data-tauri-drag-region"),
    ).toBe(true);
    const grip = container.querySelector(".fq-grip");
    expect(grip).not.toBeNull();
    expect(grip!.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(grip!.getAttribute("aria-hidden")).toBe("true");
    expect(grip!.tagName).not.toBe("BUTTON");
  });

  it("keeps provider buttons out of the drag region", async () => {
    await renderBar({ items: [HEALTHY, UNAVAILABLE, STALE, ERROR] });
    const providers = container.querySelectorAll(".fq-item");
    expect(providers.length).toBe(4);
    for (const provider of providers) {
      expect(provider.hasAttribute("data-tauri-drag-region")).toBe(false);
    }
  });

  it("renders the dock strip inside the drag root, under the shell", async () => {
    await renderBar({
      items: [HEALTHY],
      dockSlot: <div className="fq-dock-strip" />,
      dockState: "resting",
    });
    const root = container.querySelector(".fq-root")!;
    const slot = root.querySelector(".fq-dock-strip");
    expect(slot).not.toBeNull();
    // Painted before the shell so the revealed pill crossfades in above it.
    expect(
      slot!.compareDocumentPosition(root.querySelector(".fq-shell")!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(root.getAttribute("data-dock-state")).toBe("resting");
  });

  it("reports the pointer entering and leaving the whole window", async () => {
    const onPointerEnterWindow = vi.fn();
    const onPointerLeaveWindow = vi.fn();
    const props = await renderBar({
      items: [HEALTHY],
      onPointerEnterWindow,
      onPointerLeaveWindow,
    });
    const root = container.querySelector(".fq-root")!;
    // React derives enter/leave from delegated mouseover/mouseout; a null
    // relatedTarget means the window edge.
    await act(async () => {
      root.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }),
      );
    });
    await act(async () => {
      root.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: null }),
      );
    });
    expect(props.onPointerEnterWindow).toHaveBeenCalledTimes(1);
    expect(props.onPointerLeaveWindow).toHaveBeenCalledTimes(1);
  });
});

describe("FloatingQuotaBar persistent bar", () => {
  it("keeps the compact readout per state and stays untouched by the detail card", async () => {
    await renderBar({
      items: [HEALTHY, UNAVAILABLE, STALE, ERROR],
      detailId: "zai",
      pinned: true,
    });
    const percent = (id: string) =>
      container.querySelector(`[data-provider-id="${id}"] .fq-percent`)!
        .textContent;
    expect(percent("zai")).toBe("78%");
    expect(percent("grok")).toBe("—");
    expect(
      container
        .querySelector('[data-provider-id="grok"] .fq-meter')!
        .getAttribute("aria-valuetext"),
    ).toBe("unavailable");
    expect(
      container.querySelector('[data-provider-id="opencode-go"] .fq-stale-dot'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-provider-id="antigravity"] .fq-warn'),
    ).not.toBeNull();
  });

  it("keeps the collapsed segment countdown-free; reset timing stays on the card", async () => {
    await renderBar({ items: [HEALTHY, TWO_WINDOWS, STALE] });
    expect(container.querySelector(".fq-reset")).toBeNull();
    await renderBar({
      items: [TWO_WINDOWS],
      detailId: "openai-codex",
      pinned: false,
    });
    expect(
      container.querySelector('[role="dialog"]')!.textContent,
    ).toContain("Weekly reset in 6d 8h");
  });

  it("keeps degraded statuses badged in the details header", async () => {
    await renderBar({
      items: [HEALTHY, STALE, ERROR],
      detailId: "opencode-go",
      pinned: false,
    });
    expect(
      container.querySelector(".fq-popover .fq-status")!.textContent,
    ).toBe("Stale");
    await renderBar({
      items: [HEALTHY, STALE, ERROR],
      detailId: "antigravity",
      pinned: false,
    });
    expect(
      container.querySelector(".fq-popover .fq-status")!.textContent,
    ).toBe("Refresh failed");
  });

  it("lists every usable window as an inventory row in the hover preview", async () => {
    await renderBar({
      items: [TWO_WINDOWS],
      detailId: "openai-codex",
      pinned: false,
    });
    const card = container.querySelector('[role="dialog"]')!;
    // Primary reset line, then the full window inventory with per-window
    // meters — including the window the reset line names.
    expect(card.querySelector(".fq-primary-reset")!.textContent).toBe(
      "Weekly reset in 6d 8h",
    );
    const rows = Array.from(card.querySelectorAll(".fq-window-row"));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toBe("5-hour10% remaining · resets in 4h 0m");
    expect(rows[1].textContent).toBe("Weekly70% remaining · resets in 6d 8h");
  });

  it("keeps a single-window card structured like the multi-window one", async () => {
    await renderBar({ detailId: "zai", pinned: false });
    const card = container.querySelector('[role="dialog"]')!;
    expect(card.querySelector(".fq-primary-reset")!.textContent).toBe(
      "Weekly reset in 8h 24m",
    );
    const rows = Array.from(card.querySelectorAll(".fq-window-row"));
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector(".fq-window-label")!.textContent).toBe(
      "Weekly",
    );
    expect(rows[0].querySelector(".fq-meter-row")).not.toBeNull();
  });

  it("colors quota by semantic level, not provider", async () => {
    const low = item({
      providerId: "opencode-go",
      name: "OpenCode Go",
      percent: 80,
      usedPercent: 80,
    });
    const critical = item({
      providerId: "antigravity",
      name: "Google Antigravity",
      percent: 100,
      usedPercent: 100,
      windows: [{ label: "Weekly", usedPercent: 100, resetAt: RESET_AT }],
    });
    await renderBar({ items: [HEALTHY, low, critical, UNAVAILABLE] });
    const quota = (id: string) =>
      container
        .querySelector(`[data-provider-id="${id}"]`)!
        .getAttribute("data-quota");
    expect(quota("zai")).toBe("good"); // HEALTHY: 22 used → 78% remaining
    expect(quota("opencode-go")).toBe("low"); // 20% remaining
    expect(quota("antigravity")).toBe("critical"); // 0% remaining
    expect(quota("grok")).toBe("unavailable");

    await renderBar({
      items: [item({ percent: 95, usedPercent: 95 })],
      detailId: "zai",
      pinned: true,
    });
    expect(
      container.querySelector('[role="dialog"] .fq-card')!.getAttribute("data-quota"),
    ).toBe("critical"); // 5% remaining
  });
});

describe("FloatingQuotaBar with two OpenAI/Codex accounts", () => {
  const PRIMARY = "openai-codex";
  const SECONDARY = "openai-codex:secondary";

  const primary = item({
    providerId: PRIMARY,
    name: "OpenAI / Codex",
    percent: 44,
    usedPercent: 44,
    accountAlias: "Personal",
    windows: [{ label: "Weekly", usedPercent: 44, resetAt: RESET_AT }],
  });
  const secondary = item({
    providerId: SECONDARY,
    name: "OpenAI / Codex",
    percent: 86,
    usedPercent: 86,
    accountAlias: "Work",
    windows: [{ label: "Weekly", usedPercent: 86, resetAt: RESET_AT }],
  });

  const segmentOf = (id: string) =>
    container.querySelector('[data-provider-id="' + id + '"]')!;

  it("renders both accounts as their own segments", async () => {
    await renderBar({ items: [primary, secondary, HEALTHY] });
    expect(container.querySelectorAll("[data-provider-id]").length).toBe(3);
    expect(segmentOf(PRIMARY)).not.toBeNull();
    expect(segmentOf(SECONDARY)).not.toBeNull();
  });

  it("keeps the provider mark on both accounts and no account letter", async () => {
    await renderBar({ items: [primary, secondary] });
    for (const id of [PRIMARY, SECONDARY]) {
      const segment = segmentOf(id);
      // The provider mark is the OpenAI glyph, not the letter fallback a
      // second account would wear if its id were not resolved to its
      // provider.
      expect(segment.querySelector(".fq-mark svg")).not.toBeNull();
      expect(segment.querySelector(".fq-mark-fallback")).toBeNull();
    }
  });

  it("shows no account marker beside the compact percentages", async () => {
    await renderBar({ items: [primary, secondary] });
    for (const id of [PRIMARY, SECONDARY]) {
      const segment = segmentOf(id);
      // The compact readout is the percentage and nothing else: no initial,
      // no account badge, no numeric account id.
      expect(segment.querySelector(".fq-readout")!.textContent).toBe(
        id === PRIMARY ? "56%" : "14%",
      );
      expect(segment.querySelector(".fq-account-alias")).toBeNull();
      expect(segment.textContent).not.toContain("Personal");
      expect(segment.textContent).not.toContain("Work");
    }
  });

  it("names the account on the expanded card", async () => {
    await renderBar({
      items: [primary, secondary],
      detailId: SECONDARY,
      pinned: true,
    });
    const card = container.querySelector('[role="dialog"] .fq-card')!;
    expect(card.querySelector(".fq-account-alias")!.textContent).toBe("Work");
  });

  it("reads a paused account as frozen, not live", async () => {
    const paused = item({
      providerId: SECONDARY,
      name: "OpenAI / Codex",
      percent: 86,
      usedPercent: 86,
      state: "paused",
      statusLabel: "Monitoring off",
      statusClass: "paused",
    });
    await renderBar({ items: [primary, paused] });
    const segment = segmentOf(SECONDARY);
    expect(segment.className).toContain("is-paused");
    expect(segment.querySelector(".fq-percent")!.textContent).toBe("14%");
  });

  it("badges a degraded reading and leaves an absent one bare", async () => {
    // An expired session that retained a reading: the "!" marks the value.
    const expired = item({
      providerId: "antigravity",
      name: "Google Antigravity",
      state: "error",
      percent: 31,
      usedPercent: 31,
      statusLabel: "Refresh failed",
      statusClass: "error",
      error: "Session expired — sign in again to refresh quotas.",
    });
    // A provider whose local source is unavailable: no reading at all, so
    // the segment is a bare em dash and the card carries the reason.
    const unavailable = item({
      providerId: "opencode-go",
      name: "OpenCode Go",
      state: "error",
      percent: null,
      usedPercent: null,
      windowLabel: null,
      resetAt: null,
      windows: [],
      primaryReset: null,
      statusLabel: "Unavailable",
      statusClass: "error",
      error: "Provider data unavailable",
    });
    await renderBar({ items: [expired, unavailable] });
    expect(segmentOf("antigravity").querySelector(".fq-warn")).not.toBeNull();
    expect(segmentOf("opencode-go").querySelector(".fq-warn")).toBeNull();
    expect(segmentOf("opencode-go").querySelector(".fq-percent")!.textContent).toBe(
      "—",
    );
  });

  it("maps genuine 7-day countdown prefix to Weekly without altering other durations or named weekly labels", async () => {
    const cases: Array<[string, string]> = [
      ["7-day", "Weekly reset in 8h 24m"],
      ["1-day", "1-day reset in 8h 24m"],
      ["5-hour", "5-hour reset in 8h 24m"],
      ["30-day", "30-day reset in 8h 24m"],
      ["Gemini Weekly", "Gemini Weekly reset in 8h 24m"],
      ["Claude Weekly", "Claude Weekly reset in 8h 24m"],
      ["Argon Weekly", "Argon Weekly reset in 8h 24m"],
    ];
    for (const [label, expected] of cases) {
      const provider = item({
        providerId: "claude-code",
        name: "Claude Code",
        windowLabel: label,
        windows: [{ label, usedPercent: 22, resetAt: RESET_AT }],
        primaryReset: { label, resetAt: RESET_AT },
      });
      await renderBar({ items: [provider], detailId: "claude-code", pinned: true });
      const dialog = container.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector(".fq-primary-reset")!.textContent).toBe(expected);
      // The Claude Code detail row agrees with its countdown line: a genuine
      // 7-day window reads "Weekly"; every other label stays as reported.
      expect(dialog.querySelector(".fq-window-label")!.textContent).toBe(
        label === "7-day" ? "Weekly" : label,
      );
    }
  });
});
