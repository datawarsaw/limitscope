// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ClaudeNativeQuota } from "./ClaudeNativeQuota";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const receive = new Date("2026-11-30T06:58:41Z");
const reset = new Date("2026-12-01T18:00:00Z");

function openPanel(container: HTMLElement) {
  const details = container.querySelector("details")!;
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
});
