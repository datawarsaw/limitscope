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
    expect(within(main).getByTitle(/^Verified .+ \(1m ago\)$/)).toBeTruthy();
    expect(cowork.dataset.state).toBe("auth");
    expect(within(cowork).getByText("Sign-in expired")).toBeTruthy();
    expect(within(cowork).getByTitle(/^Showing last good data from .+ \(4h ago\)$/)).toBeTruthy();
    expect(main.querySelector("details")).toBeNull();
    expect(main.querySelector("p")).toBeNull();
    expect(cowork.querySelector("details")?.open).toBe(false);
    expect(cowork.textContent).toContain("C:\\codex-home-second");
    expect(main.textContent).not.toContain("%USERPROFILE%\\.codex");
  });

  it("groups off tools without warnings and routes the two kinds of switch separately", async () => {
    const setProviderMonitored = vi.fn();
    const setCodexAccount = vi.fn();
    const user = userEvent.setup();
    renderSection({ enabledIds: [], setProviderMonitored, setCodexAccount });
    const summary = screen.getByText("Turned off (1)");
    expect(summary.closest("details")?.open).toBe(false);
    await user.click(summary);
    expect(row("Mistral").textContent).toBe("Mistral");
    await user.click(screen.getByRole("switch", { name: "Monitor Mistral" }));
    expect(setProviderMonitored).toHaveBeenCalledWith("mistral", true);
    await user.click(within(row("Codex · Main")).getByRole("switch"));
    expect(setCodexAccount).toHaveBeenCalledWith("openai-codex", { monitored: false });
    expect(setProviderMonitored).toHaveBeenCalledTimes(1);
  });

  it("keeps setup help for a paused account without its own home", () => {
    renderSection({ usages: [mainLive], codexAccounts: [
      ACCOUNTS[0], { ...ACCOUNTS[1], codexHome: "", monitored: false },
    ] });
    const account = row("Codex · CoWork");
    expect(account.dataset.state).toBe("setup");
    expect(account.textContent).toContain("Set a separate Codex home");
  });

  it("points Codex guidance to Re-login in Tools", () => {
    renderSection();
    expect(row("Codex · CoWork").textContent).toContain("Use Re-login in Tools");
  });

  it("restores keyboard focus when a tool changes lists in either direction", async () => {
    const user = userEvent.setup();
    const section = (enabledIds: string[]) => (
      <ProviderConnectionsSection usages={[mistralMissing]} codexAccounts={[]}
        now={NOW} enabledIds={enabledIds} setProviderMonitored={vi.fn()} />
    );
    const view = render(section(["mistral"]));
    await user.tab();
    await user.keyboard(" ");
    view.rerender(section([]));
    expect(document.activeElement).toBe(screen.getByText("Turned off (1)"));
    await user.click(screen.getByText("Turned off (1)"));
    await user.tab();
    await user.keyboard(" ");
    view.rerender(section(["mistral"]));
    expect(document.activeElement).toBe(screen.getByRole("switch"));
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
    expect(mistral.querySelector("details")?.open).toBe(false);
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

  it("tabs to help and opens it without invoking a refresh or login", async () => {
    const user = userEvent.setup();
    renderSection();
    const cowork = row("Codex · CoWork");
    const summary = within(cowork).getByText("How to fix");
    await user.tab();
    expect(document.activeElement).toBe(within(row("Codex · Main")).getByRole("switch"));
    await user.tab();
    expect(document.activeElement).toBe(within(cowork).getByRole("switch"));
    await user.tab();
    expect(document.activeElement).toBe(summary);
    await user.click(summary);
    expect(cowork.querySelector("details")?.open).toBe(true);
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
