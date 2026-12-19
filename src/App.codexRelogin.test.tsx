// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsage } from "./types";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  refresh: vi.fn(),
  resetPreferences: vi.fn(async () => ({ ok: true, removed: true })),
  setCodexAccount: vi.fn(),
  usages: [] as ProviderUsage[],
  loading: false,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("./lib/mainWindowBounds", () => ({
  attachMainWindowBounds: () => () => {},
}));

vi.mock("./hooks/useSettings", () => ({
  useSettings: () => ({
    settings: {
      launchAtStartup: false,
      refreshIntervalMinutes: 5,
      theme: "graphite",
      quotaNotifications: false,
      providerPreferences: { order: [], hidden: [] },
      walletPreferences: { unmonitored: [], hiddenFromFloatingBar: [] },
      quotaPerspective: "remaining",
      usageIntelligence: false,
      codexAccounts: {
        accounts: [
          {
            accountId: "openai-codex",
            alias: "Main",
            codexHome: "",
            monitored: true,
          },
          {
            accountId: "openai-codex:secondary",
            alias: "CoWork",
            codexHome: "C:\\codex-home-second",
            monitored: true,
          },
        ],
      },
    },
    setLaunchAtStartup: vi.fn(),
    setRefreshInterval: vi.fn(),
    setTheme: vi.fn(),
    setQuotaNotifications: vi.fn(),
    setUsageIntelligence: vi.fn(),
    setProviderHidden: vi.fn(),
    moveProvider: vi.fn(),
    setWalletMonitored: vi.fn(),
    setWalletInFloatingBar: vi.fn(),
    setCodexAccount: mocks.setCodexAccount,
    setQuotaPerspective: vi.fn(),
    resetPreferences: mocks.resetPreferences,
    syncRefreshInterval: vi.fn(),
    startupPending: false,
    startupError: null,
    unverifiedPreferences: [],
  }),
}));

vi.mock("./hooks/useProviderUsage", () => ({
  useProviderUsage: () => ({
    usages: mocks.usages,
    wallets: [],
    loading: mocks.loading,
    lastUpdatedAt: new Date("2026-12-19T11:58:00.000Z"),
    refresh: mocks.refresh,
    refreshOverdue: false,
    stale: false,
    staleMinutes: 0,
    historyRevision: 1,
    usageIntelligenceRevision: 0,
    codexIdentityStates: [],
  }),
}));

vi.mock("./hooks/useNow", () => ({
  useNow: () => new Date("2026-12-19T12:00:00.000Z").getTime(),
}));

vi.mock("./hooks/useQuotaPredictions", () => ({
  useQuotaPredictions: () => ({
    predictionFor: () => undefined,
    historyUnavailable: false,
    clearLocalHistory: vi.fn(async () => ({ ok: true, removed: true })),
  }),
}));

vi.mock("./hooks/useUpdater", () => ({
  useUpdater: () => ({
    phase: "idle",
    update: null,
    error: null,
    currentVersion: "0.8.31",
    checkForUpdates: vi.fn(),
    installUpdate: vi.fn(),
    dismissUpdate: vi.fn(),
  }),
}));

import App from "./App";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("App Codex re-login across Status and Settings", () => {
  const originalTauri = (window as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;

  beforeEach(() => {
    vi.clearAllMocks();
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    mocks.loading = false;
    mocks.usages = [
      {
        id: "openai-codex",
        name: "OpenAI / Codex",
        status: "error",
        health: "error",
        checkedAt: "2026-12-19T11:55:00.000Z",
        limits: [],
        accountAlias: "Main",
        error: "Codex ChatGPT session is expired or was rejected.",
        errorCategory: "auth_expired",
      },
      {
        id: "openai-codex:secondary",
        name: "OpenAI / Codex",
        status: "error",
        health: "error",
        checkedAt: "2026-12-19T11:55:00.000Z",
        limits: [],
        accountAlias: "CoWork",
        error: "Codex ChatGPT session is expired or was rejected.",
        errorCategory: "not_logged_in",
      },
    ];
  });

  afterEach(() => {
    cleanup();
    if (originalTauri === undefined) {
      delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    } else {
      (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
        originalTauri;
    }
  });

  it("shares pending state between Status and Settings, invokes relogin_codex_account without calling refresh, and clears on live snapshot", async () => {
    const inflight = deferred<void>();
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "relogin_codex_account") return inflight.promise;
      return Promise.resolve([]);
    });

    const { rerender } = render(<App />);

    // Select CoWork from the Needs attention rail.
    fireEvent.click(screen.getByRole("button", { name: /Codex · CoWork/i }));
    const coWorkButton = screen.getByRole("button", { name: "Re-login CoWork" });
    fireEvent.click(coWorkButton);

    expect(mocks.invoke).toHaveBeenCalledWith("relogin_codex_account", {
      accountId: "openai-codex:secondary",
    });

    // Navigate to Settings -> Providers & Wallets while login is pending.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Providers & Wallets" }));

    // CoWork keeps its pending state in Settings and Main is blocked.
    const settingsPendingBtn = screen.getByRole("button", {
      name: "Waiting for browser sign-in for CoWork",
    });
    expect(settingsPendingBtn.hasAttribute("disabled")).toBe(false);
    expect(settingsPendingBtn.getAttribute("aria-disabled")).toBe("true");
    const settingsMainBtn = screen.getByRole("button", {
      name: "Re-login Main",
    });
    expect(settingsMainBtn.hasAttribute("disabled")).toBe(false);
    expect(settingsMainBtn.getAttribute("aria-disabled")).toBe("true");

    // Finish the mocked login promise.
    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    // Frontend must not call request_refresh (backend already requested it).
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(
      mocks.invoke.mock.calls.some(([cmd]) => cmd === "request_refresh"),
    ).toBe(false);

    // CoWork shows refreshing-quota state until the runtime snapshot turns live.
    await waitFor(() =>
      expect(
        screen
          .getByRole("group", { name: "Re-login for CoWork" })
          .getAttribute("data-relogin-phase"),
      ).toBe("refreshing"),
    );

    // Runtime snapshot arrives with live CoWork usage.
    mocks.usages = [
      mocks.usages[0],
      {
        id: "openai-codex:secondary",
        name: "OpenAI / Codex",
        status: "ok",
        health: "live",
        checkedAt: "2026-12-19T12:01:00.000Z",
        limits: [{ label: "Weekly", usedPercent: 10 }],
        accountAlias: "CoWork",
      },
    ];
    rerender(<App />);

    expect(screen.queryByRole("group", { name: "Re-login for CoWork" })).toBeNull();
    // Main is still expired and now enabled for its own re-login.
    expect(
      screen.getByRole("button", { name: "Re-login Main" }).getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("makes both Codex home inputs read-only while a login is pending", async () => {
    const inflight = deferred<void>();
    mocks.invoke.mockImplementation((cmd: string) =>
      cmd === "relogin_codex_account" ? inflight.promise : Promise.resolve([]),
    );

    render(<App />);

    // Start CoWork's login, then open Settings -> Providers & Wallets.
    fireEvent.click(screen.getByRole("button", { name: /Codex · CoWork/i }));
    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Providers & Wallets" }));

    const mainHome = screen.getByRole("textbox", {
      name: "Codex home of the Main OpenAI / Codex account",
    });
    const coWorkHome = screen.getByRole("textbox", {
      name: "Codex home of the CoWork OpenAI / Codex account",
    });
    expect(mainHome.hasAttribute("readonly")).toBe(true);
    expect(coWorkHome.hasAttribute("readonly")).toBe(true);
    expect(screen.getByText(/Codex home folders cannot change/i)).toBeTruthy();

    // Alias and monitoring stay editable.
    expect(
      screen
        .getByRole("textbox", { name: "Name of the Main OpenAI / Codex account" })
        .hasAttribute("readonly"),
    ).toBe(false);
    expect(
      screen.getByRole("switch", {
        name: "Monitor the CoWork OpenAI / Codex account",
      }),
    ).toBeTruthy();

    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    // Once the login finishes, the folders are editable again.
    expect(
      screen
        .getByRole("textbox", {
          name: "Codex home of the Main OpenAI / Codex account",
        })
        .hasAttribute("readonly"),
    ).toBe(false);
    expect(
      screen
        .getByRole("textbox", {
          name: "Codex home of the CoWork OpenAI / Codex account",
        })
        .hasAttribute("readonly"),
    ).toBe(false);
    expect(screen.queryByText(/Codex home folders cannot change/i)).toBeNull();
  });

  it("refuses to reset preferences during a login without calling the real reset", async () => {
    const inflight = deferred<void>();
    mocks.invoke.mockImplementation((cmd: string) =>
      cmd === "relogin_codex_account" ? inflight.promise : Promise.resolve([]),
    );

    render(<App />);

    // Start CoWork's login, then open Settings -> Providers & Wallets.
    fireEvent.click(screen.getByRole("button", { name: /Codex · CoWork/i }));
    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Providers & Wallets" }));

    // The pending notice is a status region linked to both Codex home inputs.
    const notice = document.getElementById("codex-login-pending-notice");
    expect(notice).not.toBeNull();
    expect(notice!.getAttribute("role")).toBe("status");
    expect(notice!.textContent).toContain("Codex login is in progress");
    for (const name of [
      "Codex home of the Main OpenAI / Codex account",
      "Codex home of the CoWork OpenAI / Codex account",
    ]) {
      expect(
        screen.getByRole("textbox", { name }).getAttribute("aria-describedby"),
      ).toBe("codex-login-pending-notice");
    }

    // The Codex home inputs ignore edits while pending.
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Codex home of the CoWork OpenAI / Codex account",
      }),
      { target: { value: "C:\\elsewhere" } },
    );
    expect(mocks.setCodexAccount).not.toHaveBeenCalled();

    // Reset preferences is refused: the real reset is never called and the
    // fixed refusal text is shown.
    fireEvent.click(screen.getByRole("button", { name: "Data & Privacy" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset preferences" }));
    expect(screen.getByText("Reset preferences?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset preferences" }));

    await waitFor(() =>
      expect(
        screen.getByText("Finish the Codex login first, then reset preferences."),
      ).toBeTruthy(),
    );
    expect(mocks.resetPreferences).not.toHaveBeenCalled();

    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });
  });
});
