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

describe("useCodexAccountRelogin — isolation between accounts", () => {
  it("per-account entries are independent: error on one does not affect the other", async () => {
    const invoker = vi
      .fn()
      .mockRejectedValueOnce({ code: "login_failed", message: "no", transient: false })
      .mockResolvedValueOnce(undefined);
    const usages = [
      expiredUsage("openai-codex", "Main"),
      expiredUsage("openai-codex:secondary", "CoWork"),
    ];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    // Main fails.
    await act(async () => {
      await result.current.startRelogin("openai-codex");
    });
    expect(result.current.entryFor("openai-codex").phase).toBe("error");
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("idle");

    // CoWork succeeds independently.
    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(result.current.entryFor("openai-codex").phase).toBe("error");
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("refreshing");
  });

  it("activeAccountId and activeTargetName track only the in-flight account", async () => {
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

    expect(result.current.activeAccountId).toBeNull();
    expect(result.current.activeTargetName).toBeNull();

    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });

    expect(result.current.activeAccountId).toBe("openai-codex:secondary");
    expect(result.current.activeTargetName).toBe("CoWork");

    await act(async () => {
      resolveLogin!();
    });

    expect(result.current.activeAccountId).toBeNull();
    expect(result.current.activeTargetName).toBeNull();
  });

  it("clearing one account's entry via snapshot does not clear the other's", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const bothExpired = [
      expiredUsage("openai-codex", "Main"),
      expiredUsage("openai-codex:secondary", "CoWork"),
    ];

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
      { initialProps: { usages: bothExpired } },
    );

    // Start logins for both (sequentially — they are serialized).
    await act(async () => {
      await result.current.startRelogin("openai-codex");
    });
    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });

    expect(result.current.entryFor("openai-codex").phase).toBe("refreshing");
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("refreshing");

    // Main's snapshot goes live; CoWork stays expired.
    await act(async () => {
      rerender({
        usages: [
          {
            ...expiredUsage("openai-codex", "Main"),
            status: "ok",
            health: "live",
            errorCategory: undefined,
            limits: [{ label: "Weekly", usedPercent: 10, resetAt: "2026-11-30T00:00:00Z" }],
          },
          expiredUsage("openai-codex:secondary", "CoWork"),
        ],
      });
    });

    expect(result.current.entryFor("openai-codex").phase).toBe("idle");
    expect(result.current.entryFor("openai-codex:secondary").phase).toBe("refreshing");
  });

  it("logins are serialized across accounts: the second waits for the first", async () => {
    const callOrder: string[] = [];
    let resolveFirst: (() => void) | null = null;
    const invoker = vi.fn().mockImplementation((accountId: string) => {
      callOrder.push(accountId);
      if (callOrder.length === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve();
    });
    const usages = [
      expiredUsage("openai-codex", "Main"),
      expiredUsage("openai-codex:secondary", "CoWork"),
    ];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    // Start Main's login (hangs).
    await act(async () => {
      void result.current.startRelogin("openai-codex");
    });
    expect(callOrder).toEqual(["openai-codex"]);

    // CoWork's login is refused while Main's is pending (serialized lock).
    await act(async () => {
      void result.current.startRelogin("openai-codex:secondary");
    });
    expect(callOrder).toEqual(["openai-codex"]);
    expect(result.current.activeAccountId).toBe("openai-codex");

    // Finish Main's login; now CoWork can start.
    await act(async () => {
      resolveFirst!();
    });
    expect(result.current.activeAccountId).toBeNull();

    await act(async () => {
      await result.current.startRelogin("openai-codex:secondary");
    });
    expect(callOrder).toEqual(["openai-codex", "openai-codex:secondary"]);
  });

  it("entryFor returns a fresh idle object for unknown account ids", () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const usages = [expiredUsage("openai-codex:secondary", "CoWork")];

    const { result } = renderHook(() =>
      useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
    );

    const entry = result.current.entryFor("nonexistent-account");
    expect(entry.phase).toBe("idle");
    expect(entry.error).toBeNull();
  });
});
