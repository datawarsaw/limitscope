// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FloatingDockStrip } from "./FloatingDockStrip";
import type { FloatingQuotaItem, FloatingWalletItem } from "../lib/floatingQuota";
import {
  dockMeterRects,
  dockSeparatorLefts,
  dockUseFirstFlameRect,
} from "../lib/floatingQuota";
import type { UseFirstResult } from "../lib/useFirst";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

const ITEMS: FloatingQuotaItem[] = [
  item({ providerId: "openai-codex", name: "OpenAI / Codex", percent: 70 }),
  item({
    providerId: "openai-codex:secondary",
    name: "OpenAI / Codex",
    percent: 52,
  }),
  item({ providerId: "claude-code", name: "Claude Code", percent: 80 }),
];

const WINNER: UseFirstResult = {
  accountId: "openai-codex:secondary",
  poolKey: "openai-codex:secondary",
  usableWeekly: 48,
  weeklyResetAt: "2026-09-29T14:00:00.000Z",
  resetsSoonest: true,
};

function wallet(): FloatingWalletItem {
  return {
    id: "openrouter",
    name: "OpenRouter",
    state: "healthy",
    balances: [{ currency: "USD", amount: 12.5 }],
    checkedAt: "2026-09-28T09:55:00.000Z",
    statusLabel: null,
  };
}

type StripProps = Parameters<typeof FloatingDockStrip>[0];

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

async function renderStrip(overrides: Partial<StripProps> = {}) {
  const props: StripProps = {
    items: ITEMS,
    exiting: false,
    ...overrides,
  };
  await act(async () => root.render(<FloatingDockStrip {...props} />));
  return props;
}

function strip(): HTMLElement {
  const element = container.querySelector<HTMLElement>(".fq-dock-strip");
  expect(element).not.toBeNull();
  return element!;
}

function meters(): HTMLElement[] {
  return Array.from(strip().querySelectorAll<HTMLElement>(".fq-dock-meter"));
}

describe("FloatingDockStrip use-first flame", () => {
  it("renders no flame when there is no winner", async () => {
    await renderStrip();
    expect(strip().querySelector(".fq-dock-flame")).toBeNull();
    // …and no meter claims the winner's spoken label.
    for (const meter of meters()) {
      expect(meter.getAttribute("aria-label")).not.toContain("use first");
    }
  });

  it("renders no flame when the winner names no visible item", async () => {
    await renderStrip({
      useFirst: { ...WINNER, accountId: "antigravity" },
    });
    expect(strip().querySelector(".fq-dock-flame")).toBeNull();
  });

  it("places one aria-hidden flame in the space left of the winner's meter", async () => {
    await renderStrip({ useFirst: WINNER });
    const flames = strip().querySelectorAll<HTMLElement>(".fq-dock-flame");
    expect(flames).toHaveLength(1);
    const flame = flames[0];
    expect(flame.getAttribute("aria-hidden")).toBe("true");
    // The same violet flame component the revealed bar uses.
    expect(flame.querySelector(".fq-use-first-flame")).not.toBeNull();

    // Position comes from the pure helper: the winner is the second item.
    const expected = dockUseFirstFlameRect(ITEMS.length, 1, false)!;
    expect(flame.style.left).toBe(`${expected.left}px`);
    expect(flame.style.top).toBe(`${expected.top}px`);

    // Meters and separators stay pixel-identical to the no-flame layout.
    const rects = dockMeterRects(ITEMS.length, false);
    meters().forEach((meter, index) => {
      expect(meter.style.left).toBe(`${rects[index].left}px`);
      expect(meter.style.width).toBe(`${rects[index].width}px`);
    });
    const separators = Array.from(
      strip().querySelectorAll<HTMLElement>(".fq-dock-sep"),
    );
    expect(separators.map((sep) => sep.style.left)).toEqual(
      dockSeparatorLefts(ITEMS.length, false).map((left) => `${left}px`),
    );
  });

  it("adds ', use first' to the winner's progressbar label only", async () => {
    await renderStrip({ useFirst: WINNER });
    const labels = meters().map((meter) => meter.getAttribute("aria-label"));
    expect(labels[0]).not.toContain("use first");
    expect(labels[1]).toContain(", use first");
    expect(labels[2]).not.toContain("use first");
    // Every meter stays a real progressbar.
    for (const meter of meters()) {
      expect(meter.getAttribute("role")).toBe("progressbar");
    }
  });

  it("keeps the flame clear of the wallet dot when a wallet is present", async () => {
    await renderStrip({ useFirst: WINNER, wallets: [wallet()] });
    const flame = strip().querySelector<HTMLElement>(".fq-dock-flame")!;
    expect(flame).not.toBeNull();
    const expected = dockUseFirstFlameRect(ITEMS.length, 1, true)!;
    expect(flame.style.left).toBe(`${expected.left}px`);
    expect(flame.style.top).toBe(`${expected.top}px`);
    // The wallet dot still renders in its own slot.
    expect(strip().querySelector(".fq-dock-wallet-dot")).not.toBeNull();
  });

  it("fades with the strip on reveal and keeps the drag region", async () => {
    await renderStrip({ useFirst: WINNER, exiting: true });
    expect(strip().className).toContain("is-exiting");
    // The flame has no animation class of its own; it inherits the strip's
    // fade. The strip keeps its drag region and group role.
    expect(strip().getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(strip().getAttribute("role")).toBe("group");
    const flame = strip().querySelector<HTMLElement>(".fq-dock-flame")!;
    expect(flame.className).toBe("fq-dock-flame");
  });
});
