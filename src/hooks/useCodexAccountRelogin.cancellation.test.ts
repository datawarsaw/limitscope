// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ProviderUsage } from "../types";
import type { CodexAccountSettings } from "../lib/codexAccounts";
import { useCodexAccountRelogin } from "./useCodexAccountRelogin";

const NOW = "2026-11-29T12:00:00Z";

const ACCOUNTS: CodexAccountSettings[] = [
  { accountId: "openai-codex", alias: "Main", codexHome: "", monitored: true },
  {
    accountId: "openai-codex:secondary",
    alias: "CoWork",
    codexHome: "C:\\codex-home-second",
    monitored: true,
  },
];

function expiredUsage(id: string, alias: string): ProviderUsage {
  return {
    id,
    name: "OpenAI / Codex",
    status: "error",
    health: "error",
    checkedAt: NOW,
    limits: [],
    errorCategory: "auth_expired",
    accountAlias: alias,
  };
}

afterEach(cleanup);

describe("useCodexAccountRelogin — cancellation (unmount during flight)", () => {
  it("unmounting during a pending login does not throw or set state", async () => {
    let resolveLogin: (() => void) | null = null;
    const invoker = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLogin = resolve;
        }),
    );
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result, unmount } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.activeAccountId).toBe("openai-codex:secondary");

    // Unmount while the login is still pending.
    unmount();

    // Resolving after unmount must not throw (mountedRef guard).
    await act(async () => {
      resolveLogin!();
    });
    // No assertion on state — the hook is gone. The test passes if no error.
  });

  it("unmounting during a pending login that later fails does not throw", async () => {
    let rejectLogin: ((err: unknown) => void) | null = null;
    const invoker = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectLogin = reject;
        }),
    );
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result, unmount } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });
    unmount();

    await act(async () => {
      rejectLogin!({ code: "login_failed", message: "no", transient: false });
    });
    // Passes if no error is thrown.
  });

  it("the active lock is per-hook-instance; a fresh mount starts clean", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const first = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );
    await act(async () => {
      void first.result.current.startRelogin("openai-codex:secondary");
    });
    first.unmount();

    // A new mount has its own activeRef — it is not blocked by the old one.
    const second = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );
    await act(async () => {
      await second.result.current.startRelogin("openai-codex:secondary");
    });
    expect(invoker).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it("entryFor returns the idle entry for accounts that never started", () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    const entry = result.current.entryFor("openai-codex");
    expect(entry.phase).toBe("idle");
    expect(entry.error).toBeNull();
    expect(entry.baselineCheckedAt).toBeNull();
    expect(entry.sawCycleLoading).toBe(false);
  });
});
