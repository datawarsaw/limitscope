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
    error: "Refresh failed: expired",
    errorCategory: "auth_expired",
    accountAlias: alias,
  };
}

afterEach(cleanup);

describe("useCodexAccountRelogin — duplicate clicks", () => {
  it("a second startRelogin while one is pending is ignored", async () => {
    let resolveLogin: (() => void) | null = null;
    const invoker = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLogin = resolve;
        }),
    );
    const usages = [
      expiredUsage("openai-codex", "Main"),
      expiredUsage("openai-codex:secondary", "CoWork"),
    ];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.activeAccountId).toBe("openai-codex:secondary");
    expect(invoker).toHaveBeenCalledTimes(1);

    // Second click on the SAME account while pending.
    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });
    expect(invoker).toHaveBeenCalledTimes(1);

    // Second click on the OTHER account while one is pending (serialized).
    await act(async () => {
      void result.current.startRelogin("openai-codex");
    });
    expect(invoker).toHaveBeenCalledTimes(1);
    expect(result.current.activeAccountId).toBe("openai-codex:secondary");

    await act(async () => {
      resolveLogin!();
    });
    expect(result.current.activeAccountId).toBeNull();
  });

  it("rapid double-click fires the invoker exactly once", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      const p1 = result.current.startRelogin("openai-codex:secondary");
      const p2 = result.current.startRelogin("openai-codex:secondary");
      await Promise.all([p1, p2]);
    });

    expect(invoker).toHaveBeenCalledTimes(1);
  });

  it("after completion, a new startRelogin is allowed", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    // After login the account is still expired (snapshot has not moved yet).
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(invoker).toHaveBeenCalledTimes(1);
    expect(result.current.activeAccountId).toBeNull();

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(invoker).toHaveBeenCalledTimes(2);
  });

  it("after an error, a manual retry is allowed", async () => {
    const invoker = vi
      .fn()
      .mockRejectedValueOnce({ code: "login_failed", message: "no", transient: false })
      .mockResolvedValueOnce(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("error");
    expect(result.current.activeAccountId).toBeNull();

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(invoker).toHaveBeenCalledTimes(2);
    expect(result.current.entryFor("openai-codex:secondary").phase).not.toBe("error");
  });

  it("the synchronous ref lock blocks clicks before React commits state", async () => {
    let resolveLogin: (() => void) | null = null;
    const invoker = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLogin = resolve;
        }),
    );
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    // Fire two starts in the same tick, before any re-render.
    const p1 = result.current.startRelogin("openai-codex:secondary");
    const p2 = result.current.startRelogin("openai-codex:secondary");

    await act(async () => {
      resolveLogin!();
      await Promise.all([p1, p2]);
    });

    expect(invoker).toHaveBeenCalledTimes(1);
  });
});
