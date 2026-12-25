// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  ClaudeNativeQuota,
  claudeNativeQuotaErrorMessage,
  type ClaudeNativeQuotaFailure,
} from "./ClaudeNativeQuota";
import { PrimaryQuotaPanel } from "./dashboard/PrimaryQuotaPanel";
import type { ProviderUsage } from "../types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const receive = new Date("2026-11-30T06:58:41Z");
const reset = new Date("2026-12-01T18:00:00Z");

const setupInfo = {
  command: '"C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  powershellCommand: '& "C:/Program Files/LimitScope/LimitScope.exe" --claude-statusline-ingest',
  settingsSnippet: '{\n  "statusLine": {\n    "type": "command"\n  }\n}',
};

const passiveLiveUsage: ProviderUsage = {
  id: "claude-code",
  name: "Claude Code",
  health: "live",
  status: "ok",
  checkedAt: "2026-11-30T06:56:41.000Z",
  sourceUpdatedAt: "2026-11-30T06:56:41.000Z",
  dataFreshness: "fresh",
  claudeStatuslineTimes: {
    receiptAt: "2026-11-30T06:57:41Z",
    fiveHourChangedAt: "2026-11-30T06:56:41Z",
    sevenDayChangedAt: "2026-11-30T02:58:41Z",
  },
  limits: [
    { label: "5-hour", usedPercent: 23.5, resetAt: "2026-11-30T10:00:00.000Z" },
    { label: "7-day", usedPercent: 41.2, resetAt: "2026-12-03T00:00:00.000Z" },
  ],
};

function openPanel(container: HTMLElement) {
  const details = container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return details;
}

function openNativeQuotaPanel(container: HTMLElement) {
  const summary = Array.from(container.querySelectorAll("summary")).find(
    (el) => el.textContent === "Native Claude quota (manual)",
  );
  const details = summary?.parentElement as HTMLDetailsElement;
  expect(details).toBeTruthy();
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return details;
}

describe("Claude native quota panel", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(cleanup);

  it("reads only on click, shows independent windows and expires at reset", async () => {
    vi.mocked(invoke).mockResolvedValue({
      receivedAt: receive.getTime() / 1000,
      fiveHour: null,
      sevenDay: { usedPercent: 29, resetsAt: reset.getTime() / 1000 },
    });
    const { container, rerender, unmount } = render(<ClaudeNativeQuota now={receive} />);
    expect(screen.queryByRole("button")).toBeNull();
    openPanel(container);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Read native quota" }));
    expect(await screen.findByText(/^29% used/)).toBeTruthy();
    expect(screen.getAllByText("Unavailable")).toHaveLength(1);
    expect(vi.mocked(invoke).mock.calls).toEqual([["refresh_claude_native_quota"]]);
    rerender(<ClaudeNativeQuota now={reset} />);
    expect(screen.queryByText(/^29% used/)).toBeNull();
    expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    unmount();
  });

  it("drops an in-flight result when the panel closes and refuses re-entry", async () => {
    let complete!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    const { container, unmount } = render(<ClaudeNativeQuota now={receive} />);
    const details = openPanel(container);
    const button = screen.getByRole("button", { name: "Read native quota" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(invoke).toHaveBeenCalledTimes(1);
    details.open = false;
    fireEvent(details, new Event("toggle"));
    complete({
      receivedAt: receive.getTime() / 1000,
      fiveHour: null,
      sevenDay: { usedPercent: 29, resetsAt: reset.getTime() / 1000 },
    });
    openPanel(container);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""));
    expect(screen.queryByText(/^29% used/)).toBeNull();
    unmount();
  });

  it("drops an in-flight rejection cleanly when the panel closes", async () => {
    let rejectRead!: (reason?: unknown) => void;
    vi.mocked(invoke).mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRead = reject;
      }),
    );
    const { container, unmount } = render(<ClaudeNativeQuota now={receive} />);
    const details = openPanel(container);
    fireEvent.click(screen.getByRole("button", { name: "Read native quota" }));
    details.open = false;
    fireEvent(details, new Event("toggle"));
    rejectRead("unsupportedCli");
    openPanel(container);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""));
    unmount();
  });

  it("removes hardcoded version guidance and distinguishes trust vs protocol errors", () => {
    const allKnownFailures: ClaudeNativeQuotaFailure[] = [
      "busy",
      "cooldown",
      "unsupportedCli",
      "unsupportedRoute",
      "unavailable",
    ];
    for (const code of allKnownFailures) {
      const text = claudeNativeQuotaErrorMessage(code);
      expect(text).not.toContain("2.1.330");
      expect(text).not.toMatch(/\b2\.\d+\.\d+\b/);
    }

    const trustMessage = claudeNativeQuotaErrorMessage("unsupportedCli");
    const protocolMessage = claudeNativeQuotaErrorMessage("unavailable");
    const routeMessage = claudeNativeQuotaErrorMessage("unsupportedRoute");
    const fallbackMessage = claudeNativeQuotaErrorMessage(new Error("ipc failure"));

    // Trust error identifies verified publisher/product verification without pinning a version.
    expect(trustMessage).toMatch(/verified Windows Claude Code/i);
    expect(trustMessage).toMatch(/publisher/i);
    expect(trustMessage).toMatch(/product/i);
    expect(trustMessage).not.toMatch(/protocol/i);
    expect(trustMessage).toMatch(/statusLine/i);

    // Protocol/read error is distinct from CLI trust rejection.
    expect(protocolMessage).not.toBe(trustMessage);
    expect(protocolMessage).toMatch(/protocol|read error/i);
    expect(protocolMessage).not.toMatch(/publisher/i);
    expect(protocolMessage).toMatch(/statusLine/i);

    // Route error stays distinct and notes passive statusLine remains usable.
    expect(routeMessage).not.toBe(trustMessage);
    expect(routeMessage).not.toBe(protocolMessage);
    expect(routeMessage).toMatch(/routing/i);
    expect(routeMessage).toMatch(/statusLine/i);

    // Busy, brief-wait, unknown and prototype-property errors are handled safely.
    expect(claudeNativeQuotaErrorMessage("busy")).toMatch(/already running/i);
    expect(claudeNativeQuotaErrorMessage("cooldown")).toMatch(/wait briefly/i);
    expect(fallbackMessage).not.toContain("ipc failure");
    expect(fallbackMessage).not.toBe(trustMessage);
    expect(fallbackMessage).not.toBe(protocolMessage);
    expect(fallbackMessage).toMatch(/statusLine/i);
    expect(claudeNativeQuotaErrorMessage("toString")).toBe(fallbackMessage);
    expect(claudeNativeQuotaErrorMessage("constructor")).toBe(fallbackMessage);
    expect(claudeNativeQuotaErrorMessage(null)).toBe(fallbackMessage);
  });

  it("renders trust vs protocol errors distinctly and clears prior native sample on failure", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({
        receivedAt: receive.getTime() / 1000,
        fiveHour: null,
        sevenDay: { usedPercent: 29, resetsAt: reset.getTime() / 1000 },
      })
      .mockRejectedValueOnce("unsupportedCli")
      .mockRejectedValueOnce("unavailable")
      .mockRejectedValueOnce("unsupportedRoute")
      .mockRejectedValueOnce(new Error("raw backend details"));

    const { container, unmount } = render(<ClaudeNativeQuota now={receive} />);
    openPanel(container);
    expect(container.textContent).not.toContain("2.1.330");

    const button = screen.getByRole("button", { name: "Read native quota" });

    // Initial success renders the manual native sample.
    fireEvent.click(button);
    expect(await screen.findByText(/^29% used/)).toBeTruthy();

    // Trust rejection clears the prior native sample and shows publisher/product guidance.
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unsupportedCli"),
      ),
    );
    expect(screen.queryByText(/^29% used/)).toBeNull();
    expect(button.getAttribute("aria-disabled")).toBeNull();

    // Protocol/read rejection renders a distinct protocol/read message.
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unavailable"),
      ),
    );

    // Route rejection renders route guidance.
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unsupportedRoute"),
      ),
    );

    // Unexpected rejection falls back cleanly without leaking raw Error text.
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unexpected"),
      ),
    );
    expect(screen.getByRole("status").textContent).not.toContain("raw backend details");
    unmount();
  });

  it("preserves passive statusLine data and controls when native reads fail or succeed", async () => {
    let nativeCall = 0;
    const nativeOutcomes: Array<() => Promise<unknown>> = [
      () => Promise.reject("unsupportedCli"),
      () => Promise.reject("unavailable"),
      () =>
        Promise.resolve({
          receivedAt: receive.getTime() / 1000,
          fiveHour: { usedPercent: 19, resetsAt: reset.getTime() / 1000 },
          sevenDay: { usedPercent: 28, resetsAt: reset.getTime() / 1000 },
        }),
    ];

    vi.mocked(invoke).mockImplementation((command: string) => {
      if (command === "get_claude_statusline_setup") {
        return Promise.resolve(setupInfo);
      }
      if (command === "refresh_claude_native_quota") {
        const outcome = nativeOutcomes[nativeCall++];
        return outcome ? outcome() : Promise.reject("unavailable");
      }
      if (command === "refresh_claude_usage") {
        return Promise.resolve({ status: "launched" });
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container, unmount } = render(
      <PrimaryQuotaPanel
        usage={passiveLiveUsage}
        now={receive}
        predictionFor={() => undefined}
        perspective="used"
      />,
    );

    // Passive statusLine data is visible before any native quota action.
    // The headline leads with the same window the floating bar shows (the
    // 80% rule keeps the 5-hour window ahead of the 41% weekly pool).
    expect(container.querySelector(".primary-window")?.textContent).toBe("5-hour");
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "Last statusLine event: 1m ago",
    );
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "7d usage changed: 4h ago",
    );
    expect(container.querySelector(".status-label")?.textContent).toContain("Recent");

    const nativeDetails = openNativeQuotaPanel(container);
    const nativeButton = within(nativeDetails).getByRole("button", { name: "Read native quota" });

    // 1. Trust failure leaves passive statusLine values and provenance intact.
    fireEvent.click(nativeButton);
    await waitFor(() =>
      expect(within(nativeDetails).getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unsupportedCli"),
      ),
    );
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "Last statusLine event: 1m ago",
    );
    expect(container.querySelector(".status-label")?.textContent).toContain("Recent");
    expect(container.querySelector(".provider-error")).toBeNull();

    // 2. Protocol/read failure leaves passive statusLine values intact and Ping Claude usable.
    fireEvent.click(nativeButton);
    await waitFor(() =>
      expect(within(nativeDetails).getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unavailable"),
      ),
    );
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "5h usage changed: 2m ago",
    );

    const pingButton = screen.getByRole("button", {
      name: "Ping Claude for usage (uses 1 request)",
    });
    fireEvent.click(pingButton);
    expect(
      await screen.findByText(/Claude launched; quota pending/i),
    ).toBeTruthy();

    // 3. Successful manual native read renders inside its panel without overwriting passive statusLine.
    fireEvent.click(nativeButton);
    expect(await within(nativeDetails).findByText(/^19% used/)).toBeTruthy();
    expect(within(nativeDetails).getByText(/^28% used/)).toBeTruthy();
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "Last statusLine event: 1m ago",
    );

    // Confirm passive statusLine setup snippet remains intact and no shared runtime refresh ran.
    expect(container.querySelector('pre[aria-label="Claude Code statusLine settings"]')?.textContent).toBe(
      setupInfo.settingsSnippet,
    );
    const calledCommands = vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);
    expect(calledCommands).not.toContain("request_refresh");
    expect(calledCommands).toContain("refresh_claude_usage");
    expect(calledCommands.filter((c) => c === "refresh_claude_native_quota")).toHaveLength(3);
    unmount();
  });

  it("preserves stale last-known passive statusLine data when native read fails", async () => {
    const stalePassiveUsage: ProviderUsage = {
      ...passiveLiveUsage,
      health: "stale",
      status: "stale",
      dataFreshness: "stale",
      claudeStatuslineTimes: {
        receiptAt: "2026-11-30T06:57:41Z",
        fiveHourChangedAt: "2026-11-30T06:30:41Z",
        sevenDayChangedAt: "2026-11-30T02:58:41Z",
      },
    };

    vi.mocked(invoke).mockImplementation((command: string) => {
      if (command === "get_claude_statusline_setup") return Promise.resolve(setupInfo);
      if (command === "refresh_claude_native_quota") return Promise.reject("unsupportedCli");
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const { container, unmount } = render(
      <PrimaryQuotaPanel
        usage={stalePassiveUsage}
        now={receive}
        predictionFor={() => undefined}
        perspective="used"
      />,
    );

    const nativeDetails = openNativeQuotaPanel(container);
    fireEvent.click(within(nativeDetails).getByRole("button", { name: "Read native quota" }));
    await waitFor(() =>
      expect(within(nativeDetails).getByRole("status").textContent).toBe(
        claudeNativeQuotaErrorMessage("unsupportedCli"),
      ),
    );

    expect(container.querySelector(".status-label")?.textContent).toContain("Last known");
    expect(container.querySelector(".primary-percent")?.textContent).toBe("24% used");
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "Last statusLine event: 1m ago",
    );
    expect(container.querySelector(".primary-source")?.textContent).toContain(
      "7d usage changed: 4h ago",
    );
    unmount();
  });
});
