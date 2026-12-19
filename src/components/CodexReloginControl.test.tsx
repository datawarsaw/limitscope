// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexReloginControl } from "./CodexReloginControl";
import { PrimaryQuotaPanel } from "./dashboard/PrimaryQuotaPanel";
import { FloatingProviderPopover } from "./FloatingProviderPopover";
import { useCodexAccountRelogin } from "../hooks/useCodexAccountRelogin";
import { floatingQuotaItems } from "../lib/floatingQuota";
import type { CodexAccountSettings } from "../lib/codexAccounts";
import type { ProviderUsage } from "../types";

const NOW = new Date("2026-12-19T12:00:00.000Z");

const ACCOUNTS: CodexAccountSettings[] = [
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
];

function expiredPrimary(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "openai-codex",
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: "2026-12-19T11:55:00.000Z",
    limits: [],
    accountAlias: "Main",
    error: "Codex ChatGPT session is expired or was rejected.",
    errorCategory: "auth_expired",
    ...overrides,
  };
}

function expiredCoWork(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    id: "openai-codex:secondary",
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: "2026-12-19T11:55:00.000Z",
    limits: [],
    accountAlias: "CoWork",
    account: { label: "acct…7788" },
    error: "Codex ChatGPT session is expired or was rejected.",
    errorCategory: "auth_expired",
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function DualAccountHarness({
  usages,
  accounts = ACCOUNTS,
  loading = false,
  invoker,
  onOpenSettings,
}: {
  usages: ProviderUsage[];
  accounts?: CodexAccountSettings[];
  loading?: boolean;
  invoker: (accountId: string) => Promise<void>;
  onOpenSettings?: () => void;
}) {
  const relogin = useCodexAccountRelogin({
    usages,
    accounts,
    loading,
    invoker,
  });
  return (
    <div>
      {usages.map((usage) => (
        <PrimaryQuotaPanel
          key={usage.id}
          usage={usage}
          now={NOW}
          predictionFor={() => undefined}
          perspective="remaining"
          codexAccounts={accounts}
          codexRelogin={relogin}
          refreshingQuota={loading}
          onOpenSettings={onOpenSettings}
        />
      ))}
    </div>
  );
}

describe("CodexReloginControl and useCodexAccountRelogin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows target account and CODEX_HOME, serializes pending logins across accounts, and blocks duplicate clicks", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);

    render(
      <DualAccountHarness
        usages={[expiredPrimary(), expiredCoWork()]}
        invoker={invoker}
      />,
    );

    const coWorkGroup = screen.getByRole("group", { name: "Re-login for CoWork" });
    expect(coWorkGroup.textContent).toContain("CoWork");
    expect(coWorkGroup.textContent).toContain("CODEX_HOME: C:\\codex-home-second");
    expect(coWorkGroup.textContent).toContain("acct…7788");

    const mainGroup = screen.getByRole("group", { name: "Re-login for Main" });
    expect(mainGroup.textContent).toContain("Default Codex home");

    const coWorkBtn = screen.getByRole("button", { name: "Re-login CoWork" });
    const mainBtn = screen.getByRole("button", { name: "Re-login Main" });

    // Start re-login on CoWork; click twice rapidly to verify duplicate-click guard.
    fireEvent.click(coWorkBtn);
    fireEvent.click(coWorkBtn);

    expect(invoker).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveBeenCalledWith("openai-codex:secondary");

    // Pending state + browser guidance on CoWork.
    const pendingBtn = screen.getByRole("button", {
      name: "Waiting for browser sign-in for CoWork",
    });
    expect(pendingBtn.hasAttribute("disabled")).toBe(false);
    expect(pendingBtn.getAttribute("aria-disabled")).toBe("true");
    expect(pendingBtn.getAttribute("aria-busy")).toBe("true");
    expect(coWorkGroup.textContent).toContain("Finish signing in to CoWork in your browser");
    expect(coWorkGroup.textContent).toContain("C:\\codex-home-second");

    // Primary account must also be blocked while CoWork's browser callback is active.
    expect(mainBtn.hasAttribute("disabled")).toBe(false);
    expect(mainBtn.getAttribute("aria-disabled")).toBe("true");
    expect(mainGroup.textContent).toContain("A Codex login for CoWork is in progress");
    fireEvent.click(mainBtn);
    expect(invoker).toHaveBeenCalledTimes(1);

    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    // After CoWork CLI completes, Main is unlocked again.
    expect(mainBtn.getAttribute("aria-disabled")).toBeNull();
  });

  it("keeps the expired card after CLI success until a refreshed snapshot arrives, then clears automatically", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);

    const { rerender } = render(
      <DualAccountHarness usages={[expiredCoWork()]} invoker={invoker} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));

    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    // Card stays in its expired state with refreshing-quota guidance until snapshot updates.
    const group = screen.getByRole("group", { name: "Re-login for CoWork" });
    expect(group.getAttribute("data-relogin-phase")).toBe("refreshing");
    expect(group.textContent).toContain("Sign-in finished for CoWork");
    expect(group.textContent).toContain("Refreshing quota automatically");

    // Simulate runtime cycle starting (`loading: true`).
    rerender(
      <DualAccountHarness
        usages={[expiredCoWork()]}
        loading={true}
        invoker={invoker}
      />,
    );
    const refreshingBtn = screen.getByRole("button", {
      name: "Refreshing quota for CoWork",
    });
    expect(refreshingBtn.hasAttribute("disabled")).toBe(false);
    expect(refreshingBtn.getAttribute("aria-disabled")).toBe("true");

    // Simulate refreshed healthy snapshot arriving from the runtime.
    const healthyCoWork: ProviderUsage = {
      id: "openai-codex:secondary",
      name: "OpenAI / Codex",
      status: "ok",
      health: "live",
      checkedAt: "2026-12-19T12:01:00.000Z",
      limits: [{ label: "Weekly", usedPercent: 18 }],
      accountAlias: "CoWork",
    };
    rerender(
      <DualAccountHarness
        usages={[healthyCoWork]}
        loading={false}
        invoker={invoker}
      />,
    );

    expect(screen.queryByRole("group", { name: "Re-login for CoWork" })).toBeNull();
    expect(screen.getByText("82% remaining")).toBeTruthy();
  });

  it("keeps keyboard focus on the Re-login button while the login is pending", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);

    render(<DualAccountHarness usages={[expiredCoWork()]} invoker={invoker} />);

    const button = screen.getByRole("button", { name: "Re-login CoWork" });
    button.focus();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);

    // aria-disabled instead of native disabled: the same button node keeps focus.
    const pendingButton = screen.getByRole("button", {
      name: "Waiting for browser sign-in for CoWork",
    });
    expect(pendingButton).toBe(button);
    expect(pendingButton.hasAttribute("disabled")).toBe(false);
    expect(pendingButton.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);

    // The click guard blocks activation while aria-disabled.
    fireEvent.click(pendingButton);
    expect(invoker).toHaveBeenCalledTimes(1);

    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });
  });

  it("keeps the guidance status region mounted when a phase has no guidance text", async () => {
    const invoker = vi.fn().mockRejectedValue({
      code: "login_failed",
      message: "no",
      transient: false,
    });

    render(<DualAccountHarness usages={[expiredCoWork()]} invoker={invoker} />);

    const group = screen.getByRole("group", { name: "Re-login for CoWork" });
    const statusBefore = within(group).getByRole("status");
    expect(statusBefore).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    await waitFor(() => expect(within(group).getByRole("alert")).toBeTruthy());

    // The error phase shows the alert; the status region stays mounted as
    // the SAME DOM node (never unmounted and recreated).
    const statusAfter = within(group).getByRole("status");
    expect(statusAfter).toBe(statusBefore);
  });

  it("surfaces a still-expired warning and retry button when the post-login refresh still reports auth_expired", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const initial = expiredCoWork({ checkedAt: "2026-12-19T11:55:00.000Z" });

    const { rerender } = render(
      <DualAccountHarness usages={[initial]} loading={false} invoker={invoker} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("group", { name: "Re-login for CoWork" })
          .getAttribute("data-relogin-phase"),
      ).toBe("refreshing"),
    );

    // A newer snapshot arrives from the refresh cycle, still expired.
    rerender(
      <DualAccountHarness
        usages={[expiredCoWork({ checkedAt: "2026-12-19T12:00:30.000Z" })]}
        loading={false}
        invoker={invoker}
      />,
    );

    const group = screen.getByRole("group", { name: "Re-login for CoWork" });
    expect(group.getAttribute("data-relogin-phase")).toBe("refresh-still-expired");
    expect(group.textContent).toContain("still reports an expired session");
    expect(
      screen.getByRole("button", { name: "Retry re-login for CoWork" }),
    ).toBeTruthy();
  });

  it("handles timeout and missing-home failures without auto-retry, supports manual retry and Open Settings", async () => {
    const onOpenSettings = vi.fn();
    const invoker = vi
      .fn()
      .mockRejectedValueOnce({
        code: "login_timeout",
        message: "The Codex login was not completed in time. Try again.",
        transient: false,
      })
      .mockRejectedValueOnce({
        code: "codex_home_missing",
        message:
          "This account's Codex home is not an existing folder. Check it in Settings.",
        transient: false,
      })
      .mockResolvedValueOnce(undefined);

    render(
      <DualAccountHarness
        usages={[expiredCoWork()]}
        invoker={invoker}
        onOpenSettings={onOpenSettings}
      />,
    );

    // First attempt times out: no automatic retry.
    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    await waitFor(() =>
      expect(
        screen.getByText("The Codex login was not completed in time. Try again."),
      ).toBeTruthy(),
    );
    expect(invoker).toHaveBeenCalledTimes(1);

    // Manual retry hits codex_home_missing -> offers Open Settings shortcut + Retry.
    fireEvent.click(
      screen.getByRole("button", { name: "Retry re-login for CoWork" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(
          "This account's Codex home is not an existing folder. Check it in Settings.",
        ),
      ).toBeTruthy(),
    );
    expect(invoker).toHaveBeenCalledTimes(2);

    const openSettingsBtn = screen.getByRole("button", { name: "Open Settings" });
    fireEvent.click(openSettingsBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // Second manual retry succeeds -> enters refreshing phase.
    fireEvent.click(
      screen.getByRole("button", { name: "Retry re-login for CoWork" }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("group", { name: "Re-login for CoWork" })
          .getAttribute("data-relogin-phase"),
      ).toBe("refreshing"),
    );
    expect(invoker).toHaveBeenCalledTimes(3);
  });

  it("notes that a paused account will refresh only after monitoring resumes", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );

    render(
      <DualAccountHarness
        usages={[expiredCoWork({ monitoringPaused: true })]}
        accounts={pausedAccounts}
        invoker={invoker}
      />,
    );

    expect(
      screen.getByText(/Monitoring is paused; resume it in Settings/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Re-login CoWork" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("group", { name: "Re-login for CoWork" })
          .getAttribute("data-relogin-phase"),
      ).toBe("completed-paused"),
    );
    expect(
      screen.getByText(/quota will refresh once you resume monitoring in Settings/i),
    ).toBeTruthy();
  });

  it("never renders Re-login for live accounts or inside the floating bar popover", () => {
    const liveCoWork: ProviderUsage = {
      id: "openai-codex:secondary",
      name: "OpenAI / Codex",
      status: "ok",
      health: "live",
      checkedAt: "2026-12-19T12:00:00.000Z",
      limits: [{ label: "Weekly", usedPercent: 25 }],
      accountAlias: "CoWork",
    };
    const fakeRelogin = {
      activeAccountId: null,
      activeTargetName: null,
      entryFor: () => ({
        phase: "idle" as const,
        error: null,
        baselineCheckedAt: null,
        sawCycleLoading: false,
      }),
      startRelogin: vi.fn(),
    };

    const { container } = render(
      <CodexReloginControl
        usage={liveCoWork}
        accounts={ACCOUNTS}
        relogin={fakeRelogin}
      />,
    );
    expect(container.firstChild).toBeNull();

    // Floating bar popover is read-only for re-login (main window only per contract).
    const [floatingExpired] = floatingQuotaItems([expiredCoWork()]);
    render(
      <FloatingProviderPopover
        item={floatingExpired}
        pinned={true}
        now={NOW}
        note="No saved provider data"
        align={0}
        exiting={false}
        onMouseEnter={() => {}}
        onMouseLeave={() => {}}
        onFocus={() => {}}
        onBlur={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /re-login/i })).toBeNull();
  });
});
