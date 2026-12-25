// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { PrimaryQuotaPanel } from "./PrimaryQuotaPanel";
import { QuotaWindowList } from "./QuotaWindowList";
import { ClaudeMoreOptions } from "../ClaudeMoreOptions";
import type { ProviderUsage } from "../../types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const now = new Date("2026-11-30T07:00:00Z");

const setupInfo = {
  command: '"C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  powershellCommand: '& "C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  settingsSnippet: '{\n  "statusLine": {\n    "type": "command"\n  }\n}',
};

/**
 * A live Claude Code reading: both windows observed together two minutes
 * ago, the next check scheduled in four minutes.
 */
const liveUsage: ProviderUsage = {
  id: "claude-code",
  name: "Claude Code",
  health: "live",
  status: "ok",
  checkedAt: "2026-11-30T06:58:00.000Z",
  sourceUpdatedAt: "2026-11-30T06:58:00.000Z",
  dataFreshness: "fresh",
  claudeStatuslineTimes: {
    receiptAt: "2026-11-30T06:58:00Z",
    fiveHourChangedAt: "2026-11-30T06:58:00Z",
    sevenDayChangedAt: "2026-11-30T06:58:00Z",
  },
  claudeLive: {
    state: "ok",
    source: "server",
    observedAt: "2026-11-30T06:58:00.000Z",
    nextCheckAt: "2026-11-30T07:04:00.000Z",
  },
  limits: [
    {
      label: "5-hour",
      usedPercent: 23.5,
      resetAt: "2026-11-30T10:00:00.000Z",
      observedAt: "2026-11-30T06:58:00.000Z",
    },
    {
      label: "7-day",
      usedPercent: 41.2,
      resetAt: "2026-12-03T00:00:00.000Z",
      observedAt: "2026-11-30T06:58:00.000Z",
    },
  ],
};

function renderPanel(usage: ProviderUsage) {
  return render(
    <PrimaryQuotaPanel
      usage={usage}
      now={now}
      predictionFor={() => undefined}
      perspective="used"
    />,
  );
}

function renderWindowList(usage: ProviderUsage) {
  return render(
    <QuotaWindowList
      usage={usage}
      now={now}
      predictionFor={() => undefined}
      perspective="used"
    />,
  );
}

describe("Claude Code live panel", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "get_claude_statusline_setup"
        ? Promise.resolve(setupInfo)
        : Promise.reject(new Error(`unexpected command: ${command}`)),
    );
  });

  afterEach(cleanup);

  it("leads with the most-depleted window under the rule shared by all providers", () => {
    const { container } = renderPanel(liveUsage);
    // The weekly pool (41%) is the most depleted of the two windows, so the
    // panel headlines it, worded the way every surface words it.
    expect(container.querySelector(".primary-window")?.textContent).toBe("Weekly");
    expect(container.querySelector(".primary-percent")?.textContent).toBe("41% used");
  });

  it("words a leading weekly window Weekly, as the bar does", () => {
    const weeklyLeading: ProviderUsage = {
      ...liveUsage,
      limits: [
        { ...liveUsage.limits[0], usedPercent: 77 },
        { ...liveUsage.limits[1], usedPercent: 85 },
      ],
    };
    const { container } = renderPanel(weeklyLeading);
    expect(container.querySelector(".primary-window")?.textContent).toBe("Weekly");
    expect(container.querySelector(".primary-percent")?.textContent).toBe("85% used");
  });

  it("keeps the controls out of the panel while live checks are reported", () => {
    const { container } = renderPanel(liveUsage);
    expect(screen.queryByRole("button", { name: /Ping Claude/i })).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).not.toContain("Passive source");
  });

  it("keeps the controls inline without a live block", () => {
    const passive: ProviderUsage = { ...liveUsage, claudeLive: undefined };
    const { container } = renderPanel(passive);
    expect(screen.getByRole("button", { name: /Ping Claude/i })).toBeTruthy();
    expect(container.textContent).toContain("Passive source");
  });

  it("collapses Ping, setup and the native read into one keyboard-operable details", () => {
    const { container } = render(<ClaudeMoreOptions usage={liveUsage} now={now} />);
    const details = container.querySelector("details.claude-more-options");
    expect(details).toBeTruthy();
    expect((details as HTMLDetailsElement | null)?.open).toBe(false);
    // A native summary inside a native details: Enter/Space toggle it without
    // any key handling of our own.
    const summary = within(details as HTMLElement).getByText("More Claude options");
    expect(summary.tagName).toBe("SUMMARY");
    expect(summary.parentElement).toBe(details);

    (details as HTMLDetailsElement).open = true;
    fireEvent(details as HTMLElement, new Event("toggle"));
    expect(
      within(details as HTMLElement).getByRole("button", { name: /Ping Claude/i }),
    ).toBeTruthy();
    expect(
      within(details as HTMLElement).getByText("Set up Claude Code monitoring (opt-in)"),
    ).toBeTruthy();
    expect(
      within(details as HTMLElement).getByText("Native Claude quota (manual)"),
    ).toBeTruthy();
  });

  it("keeps an unfinished setup visible without opening the options", () => {
    const noReceipt: ProviderUsage = { ...liveUsage, claudeStatuslineTimes: undefined };
    const { container } = renderPanel(noReceipt);
    expect(container.textContent).toContain("Set up Claude Code monitoring (opt-in)");

    const options = render(<ClaudeMoreOptions usage={noReceipt} now={now} />);
    expect(options.container.textContent).not.toContain(
      "Set up Claude Code monitoring",
    );
  });

  it("keeps an error visible without opening the options", () => {
    const errored: ProviderUsage = {
      ...liveUsage,
      status: "error",
      health: "error",
      error: "Claude Code usage could not be refreshed.",
    };
    renderPanel(errored);
    expect(screen.getByRole("alert").textContent).toContain(
      "Claude Code usage could not be refreshed.",
    );
  });
});

describe("Claude Code live window list ages", () => {
  afterEach(cleanup);

  it("shows one combined bottom line when both windows were observed together", () => {
    const { container } = renderWindowList(liveUsage);
    expect(container.textContent).toContain(
      "Updated 2 min ago · next check in about 4 min",
    );
    expect(container.querySelectorAll(".limit-age")).toHaveLength(0);
  });

  it("keeps per-row ages when the windows were observed further apart", () => {
    const apart: ProviderUsage = {
      ...liveUsage,
      limits: [
        liveUsage.limits[0],
        { ...liveUsage.limits[1], observedAt: "2026-11-30T06:40:00.000Z" },
      ],
    };
    const { container } = renderWindowList(apart);
    expect(container.querySelectorAll(".limit-age")).toHaveLength(2);
    expect(container.textContent).toContain("Next check in about 4 min");
    expect(container.textContent).not.toContain("Updated 2 min ago ·");
  });
});
