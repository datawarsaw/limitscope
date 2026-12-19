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

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(cleanup);

describe("useCodexAccountRelogin — missing usage slot", () => {
  it("keeps a refreshing entry unchanged while the account's slot is missing", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
      { initialProps: { usages: expired } },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // The snapshot read fails and the slot disappears from usages: unknown,
    // not recovered — the entry must survive.
    await act(async () => {
      rerender({ usages: [] });
    });
    const entry = result.current.entryFor(id);
    expect(entry.phase).toBe("refreshing");
    expect(entry.baselineCheckedAt).toBe(NOW);
  });

  it("treats a slot missing at login resolve as unknown and clears when it returns live", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);
    const id = "openai-codex:secondary";

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading: false, invoker }),
      { initialProps: { usages: [expiredUsage(id, "CoWork")] } },
    );

    await act(async () => {
      void result.current.startRelogin(id);
    });
    // The slot disappears while the browser login is in flight.
    await act(async () => {
      rerender({ usages: [] });
    });
    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    // Missing slot at resolve: unknown, so wait rather than delete.
    const entry = result.current.entryFor(id);
    expect(entry.phase).toBe("refreshing");
    expect(entry.baselineCheckedAt).toBeNull();

    // The slot returns with a live reading: the entry clears.
    await act(async () => {
      rerender({ usages: [liveUsage(id, "CoWork")] });
    });
    expect(result.current.entryFor(id).phase).toBe("idle");
  });

  it("settles to refresh-still-expired when the missing slot returns still expired", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading, invoker }),
      { initialProps: { usages: expired, loading: false } },
    );

    await act(async () => {
      void result.current.startRelogin(id);
    });
    await act(async () => {
      rerender({ usages: [], loading: false });
    });
    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");
    expect(result.current.entryFor(id).baselineCheckedAt).toBeNull();

    // The slot returns still expired: its stamp becomes the new baseline.
    await act(async () => {
      rerender({ usages: expired, loading: false });
    });
    const returned = result.current.entryFor(id);
    expect(returned.phase).toBe("refreshing");
    expect(returned.baselineCheckedAt).toBe(NOW);

    // A refresh cycle runs and settles without a new reading.
    await act(async () => {
      rerender({ usages: expired, loading: true });
    });
    await act(async () => {
      rerender({ usages: expired, loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("goes to completed-paused on resolve when the slot is missing and monitoring is off", async () => {
    const inflight = deferred<void>();
    const invoker = vi.fn().mockImplementation(() => inflight.promise);
    const pausedAccounts = ACCOUNTS.map((a) =>
      a.accountId === "openai-codex:secondary" ? { ...a, monitored: false } : a,
    );
    const id = "openai-codex:secondary";

    const { result, rerender } = renderHook(
      ({ usages }) =>
        useCodexAccountRelogin({ usages, accounts: pausedAccounts, loading: false, invoker }),
      { initialProps: { usages: [expiredUsage(id, "CoWork")] } },
    );

    await act(async () => {
      void result.current.startRelogin(id);
    });
    await act(async () => {
      rerender({ usages: [] });
    });
    await act(async () => {
      inflight.resolve();
      await inflight.promise;
    });

    const entry = result.current.entryFor(id);
    expect(entry.phase).toBe("completed-paused");
    expect(entry.baselineCheckedAt).toBeNull();
  });

  it("deletes the entry when the account is no longer configured", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages, accounts }) =>
        useCodexAccountRelogin({ usages, accounts, loading: false, invoker }),
      { initialProps: { usages: expired, accounts: ACCOUNTS } },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // The second account's folder is cleared, which is how it is removed.
    await act(async () => {
      rerender({
        usages: [],
        accounts: ACCOUNTS.map((a) => (a.accountId === id ? { ...a, codexHome: "" } : a)),
      });
    });
    expect(result.current.entryFor(id).phase).toBe("idle");
  });

  it("a cycle that runs and finishes while the slot is missing settles as soon as the slot returns still expired", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages, loading }) =>
        useCodexAccountRelogin({ usages, accounts: ACCOUNTS, loading, invoker }),
      { initialProps: { usages: expired, loading: false } },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");
    expect(result.current.entryFor(id).baselineCheckedAt).toBe(NOW);

    // The slot disappears: the entry survives (unknown, not recovered).
    await act(async () => {
      rerender({ usages: [], loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // A refresh cycle runs and finishes entirely while the slot is missing.
    // sawCycleLoading must still be tracked during the gap.
    await act(async () => {
      rerender({ usages: [], loading: true });
    });
    expect(result.current.entryFor(id).sawCycleLoading).toBe(true);
    await act(async () => {
      rerender({ usages: [], loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // The slot returns still expired with the same stamp: the cycle that
    // already ran and finished settles the verdict immediately.
    await act(async () => {
      rerender({ usages: expired, loading: false });
    });
    expect(result.current.entryFor(id).phase).toBe("refresh-still-expired");
  });

  it("deletes the entry when the folder is cleared while the expired usage is still present", async () => {
    const invoker = vi.fn().mockResolvedValue(undefined);
    const id = "openai-codex:secondary";
    const expired = [expiredUsage(id, "CoWork")];

    const { result, rerender } = renderHook(
      ({ usages, accounts }) =>
        useCodexAccountRelogin({ usages, accounts, loading: false, invoker }),
      { initialProps: { usages: expired, accounts: ACCOUNTS } },
    );

    await act(async () => {
      await result.current.startRelogin(id);
    });
    expect(result.current.entryFor(id).phase).toBe("refreshing");

    // The folder is cleared but the expired usage slot is still present:
    // the account is no longer configured, so the entry must go.
    await act(async () => {
      rerender({
        usages: expired,
        accounts: ACCOUNTS.map((a) =>
          a.accountId === id ? { ...a, codexHome: "" } : a,
        ),
      });
    });
    expect(result.current.entryFor(id).phase).toBe("idle");
  });
});
