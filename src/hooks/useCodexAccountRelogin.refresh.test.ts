// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ProviderUsage } from "../types";
import type { CodexAccountSettings } from "../lib/codexAccounts";
import { useCodexAccountRelogin } from "./useCodexAccountRelogin";

const NOW = "2026-11-29T12:00:00Z";
const LATER = "2026-11-29T12:05:00Z";

const ACCOUNTS: CodexAccountSettings[] = [
  { accountId: "openai-codex", alias: "Main", codexHome: "", monitored: true },
  {
    accountId: "openai-codex:secondary",
    alias: "CoWork",
    codexHome: "C:\\codex-home-second",
    monitored: true,
  },
];

function expiredUsage(id: string, alias: string, checkedAt = NOW): ProviderUsage {
  return {
    id,
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt,
    limits: [],
    errorCategory: "auth_expired",
    accountAlias: alias,
  };
}

function liveUsage(id: string, alias: string, checkedAt = LATER): ProviderUsage {
  return {
    id,
    name: "OpenAI / Codex",
    status: "ok",
    health: "live",
    checkedAt,
    limits: [{ label: "Weekly", usedPercent: 10, resetAt: "2026-11-30T00:00:00Z" }],
    accountAlias: alias,
  };
}

afterEach(cleanup);

describe("useCodexAccountRelogin — refresh reconciliation", () => {
  it("a successful login moves the account to refreshing, awaiting a new snapshot", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    const entry = result.current.entryFor("openai-codex:secondary");
    expect(entry.phase).toBe("refreshing");
    expect(entry.baselineCheckedAt).toBe(NOW);
    expect(entry.error).toBeNull();
  });

  it("the entry clears when a new snapshot reports the account is no longer expired", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const expired = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
      { initialProps: { usages: expired } },
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("refreshing");

    // A fresh snapshot arrives: the account is now live.
    await act(async () => {
      rerender({ usages: [liveUsage("openai-codex:secondary", "CoWork")] });
    });

    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("idle");
  });

  it("the entry moves to refresh-still-expired when the cycle settles without a new reading", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const expired = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading, invoker }),
      { initialProps: { usages: expired, loading: false } },
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("refreshing");

    // The runtime cycle starts (loading=true).
    await act(async () => {
      rerender({ usages: expired, loading: true });
    });
    expect(result.current.entryFor("openai-codex:secondary").sawCycleLoading).toBe(true);

    // The cycle settles (loading=false) but the snapshot still shows expired.
    await act(async () => {
      rerender({ usages: expired, loading: false });
    });
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe(
      "refresh-still-expired",
    );
  });

  it("the entry moves to refresh-still-expired when checkedAt moves but still expired", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const expired = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
      { initialProps: { usages: expired } },
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    // A new snapshot arrives with a newer checkedAt but still auth_expired.
    await act(async () => {
      rerender({
        usages: [expiredUsage("openai-codex:secondary", "CoWork", LATER)],
      });
    });

    expect(result.current.entryFor("openai-codex:secondary").phase).toBe(
      "refresh-still-expired",
    );
  });

  it("a snapshot that moves while the cycle chain is still running settles only when the chain ends", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const { result, rerender } = renderHook(
      ({ usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading, invoker }),
      { initialProps: { usages: [expiredUsage(id, "CoWork")], loading: true } },
    );
    await act(async () => {
      await result.current.startRelogin(id);
    });

    // The older cycle's stale result arrives; the follow-up is still running.
    await act(async () => {
      rerender({ usages: [expiredUsage(id, "CoWork", LATER)], loading: true });
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // Only the end of the whole chain settles the verdict.
    await act(async () => {
      rerender({ usages: [expiredUsage(id, "CoWork", LATER)], loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("a paused account goes to completed-paused instead of refreshing", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({
        usages,
        accounts: pausedAccounts,
        loading: false,
        invoker,
      }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    expect(result.current.entryFor("openai-codex:secondary").phase).toBe(
      "completed-paused",
    );
  });

  it("completed-paused clears when monitoring resumes and a cycle runs", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ accounts, usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts, loading, invoker }),
      {
        initialProps: {
          accounts: pausedAccounts,
          usages: expired,
          loading: false,
        },
      },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("completed-paused");

    // Monitoring resumes and a refresh cycle starts.
    await act(async () => {
      rerender({ accounts: ACCOUNTS, usages: expired, loading: true });
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");
    expect(result.current.entryFor(id).sawCycleLoading).toBe(true);

    // The cycle finishes but the snapshot still reports expired: the entry
    // settles to refresh-still-expired, proving the full cycle ran.
    await act(async () => {
      rerender({ accounts: ACCOUNTS, usages: expired, loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("completed-paused goes to refreshing when monitoring resumes before any cycle runs", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ accounts, usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts, loading, invoker }),
      {
        initialProps: {
          accounts: pausedAccounts,
          usages: expired,
          loading: false,
        },
      },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("completed-paused");

    // Monitoring resumes while no refresh cycle is running: the entry waits
    // for the next cycle instead of being deleted.
    await act(async () => {
      rerender({ accounts: ACCOUNTS, usages: expired, loading: false });
    });
    const entry = result.current.entryFor(id);
    expect(entry.phase).toBe("refreshing");
    expect(entry.baselineCheckedAt).toBe(NOW);

    // The entry still settles: a cycle that ends still expired reports it.
    await act(async () => {
      rerender({ accounts: ACCOUNTS, usages: expired, loading: true });
    });
    await act(async () => {
      rerender({ accounts: ACCOUNTS, usages: expired, loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("resuming monitoring goes to refreshing even while usage.monitoringPaused still lags true, and settles on a moved stamp", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const id = "openai-codex:secondary";
    // Realistic: the runtime snapshot's monitoringPaused lags behind the
    // account setting and only clears in the closing snapshot.
    const laggingExpired: ProviderUsage[] = [
      { ...expiredUsage(id, "CoWork", NOW), monitoringPaused: true },
    ];

    const { result, rerender } = renderHook(
      ({ accounts, usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts, loading, invoker }),
      {
        initialProps: {
          accounts: pausedAccounts,
          usages: laggingExpired,
          loading: false,
        },
      },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("completed-paused");

    // Monitoring resumes in Settings (account.monitored=true) but the
    // snapshot still says monitoringPaused=true with a moved checkedAt.
    // Paused must follow the account setting only, so the entry resumes.
    await act(async () => {
      rerender({
        accounts: ACCOUNTS,
        usages: [{ ...expiredUsage(id, "CoWork", LATER), monitoringPaused: true }],
        loading: false,
      });
    });
    const resumed = result.current.entryFor(id);
    expect(resumed.phase).toBe("refreshing");
    expect(resumed.baselineCheckedAt).toBe(LATER);

    // The closing snapshot clears monitoringPaused and moves the stamp
    // again: the entry settles as still expired.
    await act(async () => {
      rerender({
        accounts: ACCOUNTS,
        usages: [expiredUsage(id, "CoWork", "2026-11-29T12:10:00Z")],
        loading: false,
      });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("pausing during refreshing parks the entry as completed-paused", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ accounts, usages }) =>
        useCodexAccountRelogin({ usages, accounts, loading: false, invoker }),
      { initialProps: { accounts: ACCOUNTS, usages: expired } },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // The user pauses monitoring mid-refresh: the entry parks instead of
    // settling or staying in refreshing.
    await act(async () => {
      rerender({
        accounts: ACCOUNTS.map((a) =>
          a.accountId === id ? { ...a, monitored: false } : a,
        ),
        usages: expired,
      });
    });
    expect(result.current.entryFor(id).phase).toBe("completed-paused");
  });

  it("the hook never calls request_refresh itself — the backend owns that", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    // The only call made was the injected invoker (the relogin IPC).
    // No refresh was requested by the hook.
    expect(invoker).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveBeenCalledWith("openai-codex:secondary");
  });

  it("a failed login sets the error phase with the normalized error", async () => {
    const invoker = vi.fn().mockRejectedValue({
      code: "login_timeout",
      message: "The Codex login was not completed in time. Try again.",
      transient: false,
    });
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    const entry = result.current.entryFor("openai-codex:secondary");
    expect(entry.phase).toBe("error");
    expect(entry.error?.code).toBe("login_timeout");
    expect(entry.error?.retryable).toBe(true);
    expect(result.current.activeAccountId).toBeNull();
  });
});
