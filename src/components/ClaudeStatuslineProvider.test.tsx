// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrimaryQuotaPanel } from "./dashboard/PrimaryQuotaPanel";
import { FloatingProviderPopover } from "./FloatingProviderPopover";
import {
  chainedCommand,
  chainedSnippet,
  ClaudeStatuslineSetup,
} from "./ClaudeStatuslineSetup";
import { floatingQuotaItems } from "../lib/floatingQuota";
import { providerSourceNote, providerStatusPresentation } from "../lib/v03Integration";
import { shortProviderName } from "../lib/dashboard";
import type { ProviderUsage } from "../types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const now = new Date("2026-11-17T12:00:00Z");
const live: ProviderUsage = {
  id: "claude-code",
  name: "Claude Code",
  health: "live",
  status: "ok",
  checkedAt: "2026-11-17T11:58:00.000Z",
  sourceUpdatedAt: "2026-11-17T11:58:00.000Z",
  dataFreshness: "fresh",
  claudeStatuslineTimes: { receiptAt: "2026-11-17T11:59:00Z", fiveHourChangedAt: "2026-11-17T11:58:00Z", sevenDayChangedAt: "2026-11-17T08:00:00Z" },
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: "2026-11-17T15:00:00.000Z" },
    { label: "7-day", usedPercent: 41.2, resetAt: "2026-11-20T00:00:00.000Z" },
  ],
};
const noData: ProviderUsage = {
  id: "claude-code",
  name: "Claude Code",
  health: "unavailable",
  status: "error",
  checkedAt: "2026-11-17T12:00:00.000Z",
  limits: [],
  error: "No Claude Code status line data has been received yet.",
  errorCategory: "statusline_no_data",
};

const setupInfo = {
  command: '"C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  powershellCommand: '& "C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  settingsSnippet: '{\n  "statusLine": {\n    "type": "command"\n  }\n}',
};

const container = document.createElement("div");
document.body.append(container);
let root = createRoot(container);
afterEach(async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  invoke.mockReset();
});
async function render(element: React.ReactNode) {
  await act(async () => root.render(element));
}

describe("Claude Code provider presentation", () => {
  it("uses a short name and leads with the 5-hour window on the floating deck", () => {
    expect(shortProviderName(live)).toBe("Claude");
    const [item] = floatingQuotaItems([live]);
    // The 5-hour session window leads: the weekly pool (41.2%) is below the
    // 80% takeover threshold, so the segment shows the window a working
    // session spends, and the weekly window rides along as the secondary.
    expect(item.windowLabel).toBe("5-hour");
    expect(item.usedPercent).toBe(23.5);
    expect(item.secondary).toEqual({ label: "7-day", usedPercent: 41.2 });
    expect(item.windows.map((w) => [w.label, w.usedPercent])).toEqual([
      ["5-hour", 23.5],
      ["7-day", 41.2],
    ]);
  });

  it("renders the leading 5-hour countdown while retaining both windows' metadata", async () => {
    const [item] = floatingQuotaItems([live]);
    expect(item.windowLabel).toBe("5-hour");
    expect(item.primaryReset?.label).toBe("5-hour");

    await render(
      <FloatingProviderPopover
        item={item}
        pinned={false}
        now={now}
        note={null}
        align={0}
        exiting={false}
        onMouseEnter={() => {}}
        onMouseLeave={() => {}}
        onFocus={() => {}}
        onBlur={() => {}}
      />,
    );

    // The headline countdown describes the same window as the headline
    // number: the 5-hour window's own reset (15:00, three hours out).
    expect(container.querySelector(".fq-primary-reset")?.textContent).toBe(
      "5-hour reset in 3h 0m",
    );
    // The detail rows keep both windows; the weekly one is named Weekly
    // while the raw "7-day" label stays in the stored metadata asserted above.
    const windowLabels = Array.from(
      container.querySelectorAll(".fq-window-label"),
    ).map((el) => el.textContent);
    expect(windowLabels).toEqual(["5-hour", "Weekly"]);
  });

  it("states provenance and the passive limitation, never a live-poll claim", () => {
    const note = providerSourceNote(live, now);
    expect(note).toContain("Last statusLine event: 1m ago");
    expect(note).toContain("5h usage changed: 2m ago");
    expect(note).toContain("7d usage changed: 4h ago");
    expect(note).toContain("does not confirm a quota refresh");
    expect(providerStatusPresentation(live, now).label).toBe("Recent");
    expect(providerSourceNote(noData, now)).toContain("Last statusLine event: Unknown");
    expect(providerStatusPresentation(noData).label).toBe("Unavailable");
  });

  it("shows idle data as stale, not live", () => {
    const stale: ProviderUsage = {
      ...live,
      health: "stale",
      status: "stale",
      dataFreshness: "stale",
      claudeStatuslineTimes: {
        receiptAt: "2026-11-17T11:59:00Z",
        fiveHourChangedAt: "2026-11-17T11:40:00Z",
        sevenDayChangedAt: "2026-11-17T08:00:00Z",
      },
    };
    expect(providerStatusPresentation(stale, now).label).toBe("Last known");
    expect(providerSourceNote({ ...stale, sourceUpdatedAt: "2026-11-17T11:42:00Z" }, now)).toContain("7d usage changed: 4h ago");
    expect(floatingQuotaItems([stale], now)[0].statusLabel).toBe("Last known");
  });

  it("preserves unknown health and does not claim a check time for missing source data", () => {
    expect(providerStatusPresentation({ ...live, health: "unknown" })).toEqual({ label: "Unknown", className: "unknown" });
    const stale: ProviderUsage = {
      ...live,
      health: "stale",
      status: "stale",
      dataFreshness: "stale",
      claudeStatuslineTimes: {
        receiptAt: "2026-11-17T11:59:00Z",
        fiveHourChangedAt: "2026-11-17T11:40:00Z",
        sevenDayChangedAt: "2026-11-17T08:00:00Z",
      },
    };
    for (const usage of [
      { ...stale, sourceUpdatedAt: undefined },
      { ...stale, sourceUpdatedAt: "invalid" },
      { ...stale, limits: [] },
    ]) {
      expect(providerStatusPresentation(usage, now).label).toBe("Last known");
      expect(providerSourceNote(usage, now)).toContain("Last statusLine event: 1m ago");
    }
  });

  it("shows last known age and retained values on both surfaces", async () => {
    invoke.mockResolvedValue(setupInfo);
    const stale: ProviderUsage = {
      ...live,
      health: "stale",
      status: "stale",
      dataFreshness: "stale",
      sourceUpdatedAt: "2026-11-17T11:42:00Z",
      claudeStatuslineTimes: {
        receiptAt: "2026-11-17T11:59:00Z",
        fiveHourChangedAt: "2026-11-17T11:40:00Z",
        sevenDayChangedAt: "2026-11-17T08:00:00Z",
      },
    };
    await render(<PrimaryQuotaPanel usage={stale} now={now} predictionFor={() => undefined} perspective="used" />);
    expect(container.textContent).toContain("Last known");
    expect(container.textContent).toContain("7d usage changed: 4h ago");
    // The headline leads with the same window the floating bar shows: the
    // 80% rule keeps the 5-hour window ahead while the weekly pool (41%) is
    // under the takeover threshold, and the panel words it as the bar does.
    expect(container.querySelector(".primary-window")?.textContent).toBe("5-hour");
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    await render(<FloatingProviderPopover item={floatingQuotaItems([stale], now)[0]} pinned={false} now={now} note={null} align={0} exiting={false} onMouseEnter={() => {}} onMouseLeave={() => {}} onFocus={() => {}} onBlur={() => {}} />);
    expect(container.textContent).toContain("Last known");
    expect(container.textContent).toContain("7d usage changed: 4h ago");
    expect(container.textContent).toContain("does not confirm a quota refresh");
    const note = providerSourceNote(stale, now, { includeAccount: false });
    await render(<FloatingProviderPopover item={floatingQuotaItems([stale], now)[0]} pinned={false} now={now} note={note} align={0} exiting={false} onMouseEnter={() => {}} onMouseLeave={() => {}} onFocus={() => {}} onBlur={() => {}} />);
    expect(container.textContent).toContain("Last known");
    expect(container.textContent?.match(/Last statusLine event/g)).toHaveLength(1);
    expect(container.textContent).toContain("does not confirm a quota refresh");
  });

  it("a missing provider reports no quota windows and never a 0% reading", async () => {
    invoke.mockResolvedValue(setupInfo);
    expect(floatingQuotaItems([noData])[0].usedPercent).toBeNull();
    await render(
      <PrimaryQuotaPanel usage={noData} now={now} predictionFor={() => undefined} perspective="used" />,
    );
    expect(container.textContent).not.toMatch(/\b0%/);
    expect(container.textContent).toContain("No Claude Code status line data has been received yet.");
    expect(container.textContent).toContain("Passive source");
  });
});

describe("Claude Code opt-in setup", () => {
  it("reads the command once, displays it, and writes nothing", async () => {
    invoke.mockResolvedValue(setupInfo);
    await render(<ClaudeStatuslineSetup />);
    expect(invoke.mock.calls).toEqual([["get_claude_statusline_setup"]]);
    const text = container.textContent ?? "";
    expect(text).toContain("LimitScope never edits that file");
    expect(text).toContain("Already have a statusLine? Don't replace it");
    expect(text).toContain("YOUR_EXISTING_COMMAND");
    expect(container.querySelector('pre[aria-label="Claude Code statusLine settings"]')?.textContent).toBe(
      setupInfo.settingsSnippet,
    );
    // The PowerShell spelling differs, so it is offered separately.
    expect(text).toContain(setupInfo.powershellCommand);
  });

  it("offers a manual path, not a silent install, when the path cannot be quoted", async () => {
    invoke.mockResolvedValue({ command: null, powershellCommand: null, settingsSnippet: null });
    await render(<ClaudeStatuslineSetup />);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("can't be quoted safely");
    expect(container.querySelector("pre")).toBeNull();
  });

  it("fails closed when the setup command cannot be read", async () => {
    invoke.mockRejectedValue(new Error("denied"));
    await render(<ClaudeStatuslineSetup />);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Nothing was changed");
  });

  it("builds a correctly escaped chained settings entry that keeps the existing command", () => {
    const chained = chainedCommand("C:/x/LimitScope.exe --claude-statusline-ingest");
    expect(chained).toBe(
      `input=$(cat); printf '%s' "$input" | C:/x/LimitScope.exe --claude-statusline-ingest; printf '%s' "$input" | YOUR_EXISTING_COMMAND`,
    );
    const parsed = JSON.parse(chainedSnippet("C:/x/LimitScope.exe --claude-statusline-ingest"));
    expect(parsed.statusLine.type).toBe("command");
    expect(parsed.statusLine.command).toBe(chained);
  });
});
