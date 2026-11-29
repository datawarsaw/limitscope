// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProviderUsage } from "../../types";
import type { CodexAccountSettings } from "../../lib/codexAccounts";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import { ProviderConnectionsSection } from "./ProviderConnectionsSection";

const NOW = new Date("2026-11-29T12:00:00Z");
const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();
const hoursAhead = (hours: number) =>
  new Date(NOW.getTime() + hours * 3_600_000).toISOString();

const ACCOUNTS: CodexAccountSettings[] = [
  { accountId: "openai-codex", alias: "Main", codexHome: "", monitored: true },
  {
    accountId: "openai-codex:secondary",
    alias: "CoWork",
    codexHome: "C:\\codex-home-second",
    monitored: true,
  },
];

function codex(id: string, overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id,
    name: "OpenAI / Codex",
    status: "ok",
    health: "live",
    checkedAt: minutesAgo(1),
    limits: [{ label: "Weekly", usedPercent: 30, resetAt: hoursAhead(40) }],
    account: { label: "account ••7d10b6e8", identity: "chatgpt-v2:secret-binding" },
    ...overrides,
  };
}

const mainLive = codex("openai-codex", { accountAlias: "Main" });
const coworkExpired = codex("openai-codex:secondary", {
  accountAlias: "CoWork",
  health: "error",
  status: "error",
  error: "Refresh failed: expired",
  errorCategory: "auth_expired",
  checkedAt: minutesAgo(240),
});
const mistralMissing: ProviderUsage = {
  id: "mistral",
  name: "Mistral",
  status: "error",
  health: "unavailable",
  checkedAt: minutesAgo(1),
  limits: [],
  error: "No Mistral key",
  errorCategory: "credential_missing",
};

function renderSection(
  props: Partial<Parameters<typeof ProviderConnectionsSection>[0]> = {},
) {
  return render(
    <ProviderConnectionsSection
      usages={[mainLive, coworkExpired, mistralMissing]}
      codexAccounts={ACCOUNTS}
      now={NOW}
      {...props}
    />,
  );
}

function row(name: string): HTMLElement {
  return screen.getByRole("listitem", { name });
}

afterEach(() => {
  cleanup();
  tauri.invoke.mockReset();
  vi.useRealTimers();
});

describe("ProviderConnectionsSection", () => {
  it("keeps one account's expired sign-in separate from the healthy primary", () => {
    renderSection();
    const main = row("Codex · Main");
    const cowork = row("Codex · CoWork");
    expect(main.dataset.state).toBe("connected");
    expect(within(main).getByText("Connected")).toBeTruthy();
    expect(within(main).getByText(/^Verified .+ \(1m ago\)$/)).toBeTruthy();
    expect(cowork.dataset.state).toBe("auth");
    expect(within(cowork).getByText("Sign-in expired")).toBeTruthy();
    expect(within(cowork).getByText(/^Showing last good data from .+ \(4h ago\)$/)).toBeTruthy();
    // Guidance opens only where action is needed.
    expect(main.querySelector("details")?.open).toBe(false);
    expect(cowork.querySelector("details")?.open).toBe(true);
    expect(cowork.textContent).toContain("C:\\codex-home-second");
    expect(main.textContent).toContain("%USERPROFILE%\\.codex");
  });

  it("never renders account attribution or identity material", () => {
    renderSection();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("7d10b6e8");
    expect(text).not.toContain("chatgpt-v2");
  });

  it("shows Mistral setup guidance with its Credential Manager target", () => {
    renderSection();
    const mistral = row("Mistral");
    expect(within(mistral).getByText("Setup needed")).toBeTruthy();
    expect(mistral.querySelector("details")?.open).toBe(true);
    expect(mistral.textContent).toContain("ai.mistral.vibe");
  });

  it("lists a configured Codex account the runtime has not reported as awaiting, and an unconfigured one as setup", () => {
    renderSection({ usages: [mainLive] });
    expect(row("Codex · CoWork").dataset.state).toBe("awaiting");
    cleanup();
    renderSection({
      usages: [mainLive],
      codexAccounts: [ACCOUNTS[0], { ...ACCOUNTS[1], codexHome: "" }],
    });
    const cowork = row("Codex · CoWork");
    expect(cowork.dataset.state).toBe("setup");
    expect(within(cowork).queryByRole("button", { name: /Copy/ })).toBeNull();
  });

  it("exposes native help disclosures and directs refresh to the existing toolbar", async () => {
    const user = userEvent.setup();
    renderSection();
    const main = row("Codex · Main");
    const summary = within(main).getByText("How to connect Codex · Main");
    await user.tab();
    expect(document.activeElement).toBe(summary);
    expect(screen.getByText(/use Refresh in the toolbar/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("states are text, not color alone, and every summary is reachable by its row name", () => {
    renderSection();
    for (const name of ["Codex · Main", "Codex · CoWork", "Mistral"]) {
      const item = row(name);
      expect(item.querySelector(".status-dot")?.getAttribute("aria-hidden")).toBe("true");
      expect(item.querySelector(".provider-connection-state")?.textContent?.length).toBeGreaterThan(0);
    }
  });

});
