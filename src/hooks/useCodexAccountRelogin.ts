import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isCodexAccountConfigured,
  type CodexAccountSettings,
} from "../lib/codexAccounts";
import {
  codexReloginTarget,
  invokeCodexAccountRelogin,
  isCodexAuthExpired,
  normalizeCodexReloginError,
  type CodexReloginError,
} from "../lib/codexAccountRelogin";
import { CODEX_PROVIDER_ID } from "../lib/providerIds";
import type { ProviderUsage } from "../types";

export type CodexAccountReloginPhase =
  | "idle"
  | "pending"
  | "refreshing"
  | "refresh-still-expired"
  | "completed-paused"
  | "error";

export type CodexAccountReloginEntry = {
  phase: CodexAccountReloginPhase;
  error: CodexReloginError | null;
  /** The usage checkedAt stamp when the CLI finished, to detect post-login snapshots. */
  baselineCheckedAt: string | null;
  /** Whether a runtime refresh cycle was observed in flight after login finished. */
  sawCycleLoading: boolean;
};

export const IDLE_RELOGIN_ENTRY: CodexAccountReloginEntry = {
  phase: "idle",
  error: null,
  baselineCheckedAt: null,
  sawCycleLoading: false,
};

export type CodexAccountReloginController = {
  /** Account id currently running `relogin_codex_account`, or null. */
  activeAccountId: string | null;
  /** Display name of the currently active login target, if any. */
  activeTargetName: string | null;
  /** Current re-login UI state for one account. */
  entryFor: (accountId: string) => CodexAccountReloginEntry;
  /** Start (or manually retry) the CLI browser login for one Codex account. */
  startRelogin: (accountId: string) => Promise<void>;
};

export type UseCodexAccountReloginOptions = {
  usages: readonly ProviderUsage[];
  accounts: readonly CodexAccountSettings[];
  /** Runtime refresh cycle loading state (from useProviderUsage). */
  loading: boolean;
  /** Injectable IPC runner for unit tests; defaults to invokeCodexAccountRelogin. */
  invoker?: (accountId: string) => Promise<void>;
};

/**
 * Main-window controller for expired Codex account re-login.
 *
 * Mounted once at the top of `App` so:
 * - Logins are serialized across all Codex accounts (matching the CLI's single
 *   local callback port and the backend's `LOGIN_RUNNING` guard).
 * - Switching between Status and Settings, or between Primary and CoWork, keeps
 *   an in-flight browser login visible and prevents duplicate calls.
 * - Resolution never calls `request_refresh` (the backend triggers one refresh
 *   on CLI success); the account leaves its expired state only when a runtime
 *   snapshot says so.
 */
export function useCodexAccountRelogin({
  usages,
  accounts,
  loading,
  invoker = invokeCodexAccountRelogin,
}: UseCodexAccountReloginOptions): CodexAccountReloginController {
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [entries, setEntries] = useState<Record<string, CodexAccountReloginEntry>>(
    {},
  );

  // Synchronous lock to block rapid double-clicks before React commits state.
  const activeRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const usagesRef = useRef(usages);
  usagesRef.current = usages;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reconcile per-account post-login states against incoming runtime snapshots.
  useEffect(() => {
    setEntries((previous) => {
      const keys = Object.keys(previous);
      if (keys.length === 0) return previous;

      let changed = false;
      const next: Record<string, CodexAccountReloginEntry> = { ...previous };

      for (const accountId of keys) {
        const entry = previous[accountId];
        if (!entry || entry.phase === "pending" || entry.phase === "idle") {
          continue;
        }
        const usage = usages.find((item) => item.id === accountId);
        const account = accounts.find((item) => item.accountId === accountId);
        if (usage === undefined) {
          // A missing slot means the snapshot read failed, not that the
          // account recovered: keep the entry unchanged unless the account
          // is no longer configured at all.
          if (account === undefined || !isCodexAccountConfigured(account)) {
            delete next[accountId];
            changed = true;
          }
          continue;
        }
        if (account === undefined || !isCodexAuthExpired(usage)) {
          delete next[accountId];
          changed = true;
          continue;
        }
        const paused =
          usage.monitoringPaused === true || account.monitored === false;

        if (entry.phase === "refreshing") {
          // baselineCheckedAt is null when the slot was missing as the login
          // resolved; the first snapshot that returns becomes the baseline.
          const baselineCheckedAt = entry.baselineCheckedAt ?? usage.checkedAt;
          const sawCycleLoading = entry.sawCycleLoading || loading;
          const checkedAtMoved =
            entry.baselineCheckedAt !== null &&
            usage.checkedAt !== entry.baselineCheckedAt;
          const cycleSettled = entry.sawCycleLoading && !loading;
          // While a chain is still running, a moved stamp can belong to a
          // cycle that began before the login finished.
          if (!loading && (checkedAtMoved || cycleSettled)) {
            next[accountId] = {
              ...entry,
              phase: "refresh-still-expired",
            };
            changed = true;
          } else if (
            baselineCheckedAt !== entry.baselineCheckedAt ||
            sawCycleLoading !== entry.sawCycleLoading
          ) {
            next[accountId] = { ...entry, baselineCheckedAt, sawCycleLoading };
            changed = true;
          }
        } else if (entry.phase === "completed-paused" && !paused) {
          // Monitoring resumed: wait for the next refresh cycle with the
          // current stamp as baseline, whether or not one is already running.
          next[accountId] = {
            phase: "refreshing",
            error: null,
            baselineCheckedAt: usage.checkedAt,
            sawCycleLoading: loading,
          };
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [usages, accounts, loading]);

  const startRelogin = useCallback(
    async (accountId: string) => {
      // One login at a time across all accounts; ignore duplicate clicks.
      if (activeRef.current !== null) return;
      activeRef.current = accountId;
      setActiveAccountId(accountId);
      setEntries((previous) => ({
        ...previous,
        [accountId]: {
          phase: "pending",
          error: null,
          baselineCheckedAt: null,
          sawCycleLoading: false,
        },
      }));

      try {
        await invoker(accountId);
        if (!mountedRef.current) return;
        activeRef.current = null;
        setActiveAccountId(null);

        const usage = usagesRef.current.find((item) => item.id === accountId);
        const account = accountsRef.current.find(
          (item) => item.accountId === accountId,
        );
        setEntries((previous) => {
          const next = { ...previous };
          if (usage === undefined) {
            // The slot is missing (a snapshot read failed), so the account's
            // state is unknown rather than recovered: wait for the slot to
            // return, unless the account is no longer configured.
            if (account === undefined || !isCodexAccountConfigured(account)) {
              delete next[accountId];
              return next;
            }
            next[accountId] =
              account.monitored === false
                ? {
                    phase: "completed-paused",
                    error: null,
                    baselineCheckedAt: null,
                    sawCycleLoading: false,
                  }
                : {
                    phase: "refreshing",
                    error: null,
                    baselineCheckedAt: null,
                    sawCycleLoading: loadingRef.current,
                  };
            return next;
          }
          if (account === undefined || !isCodexAuthExpired(usage)) {
            delete next[accountId];
            return next;
          }
          const paused =
            usage.monitoringPaused === true || account.monitored === false;
          if (paused) {
            next[accountId] = {
              phase: "completed-paused",
              error: null,
              baselineCheckedAt: usage.checkedAt,
              sawCycleLoading: false,
            };
            return next;
          }
          next[accountId] = {
            phase: "refreshing",
            error: null,
            baselineCheckedAt: usage.checkedAt,
            sawCycleLoading: loadingRef.current,
          };
          return next;
        });
      } catch (rawError) {
        if (!mountedRef.current) return;
        activeRef.current = null;
        setActiveAccountId(null);
        const normalized = normalizeCodexReloginError(rawError);
        setEntries((previous) => ({
          ...previous,
          [accountId]: {
            phase: "error",
            error: normalized,
            baselineCheckedAt: null,
            sawCycleLoading: false,
          },
        }));
      }
    },
    [invoker],
  );

  const entryFor = useCallback(
    (accountId: string): CodexAccountReloginEntry =>
      entries[accountId] ?? IDLE_RELOGIN_ENTRY,
    [entries],
  );

  const activeTargetName = useMemo(() => {
    if (!activeAccountId) return null;
    const usage = usages.find((item) => item.id === activeAccountId);
    if (usage) {
      return codexReloginTarget(usage, accounts).displayName;
    }
    const account = accounts.find((item) => item.accountId === activeAccountId);
    const fallback =
      activeAccountId === CODEX_PROVIDER_ID
        ? "Primary account"
        : "Second account";
    return account?.alias.trim() || fallback;
  }, [activeAccountId, usages, accounts]);

  return useMemo(
    () => ({
      activeAccountId,
      activeTargetName,
      entryFor,
      startRelogin,
    }),
    [activeAccountId, activeTargetName, entryFor, startRelogin],
  );
}
