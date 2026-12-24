import { useLayoutEffect, useRef } from "react";
import { CodexReloginControl } from "../CodexReloginControl";
import { isCodexAuthExpired } from "../../lib/codexAccountRelogin";
import type { CodexAccountReloginController } from "../../hooks/useCodexAccountRelogin";
import type { ProviderUsage } from "../../types";
import { shortProviderName } from "../../lib/dashboard";
import {
  isCodexAccountConfigured,
  type CodexAccountSettings,
} from "../../lib/codexAccounts";
import { CODEX_PROVIDER_ID, isCodexProviderId } from "../../lib/providerIds";
import {
  absentAccountPresentation,
  connectionGuidance,
  connectionNeedsAction,
  connectionPresentation,
  connectionSourceLine,
  type CodexGuidanceInput,
  type ConnectionPresentation,
} from "../../lib/providerConnections";

export type ProviderConnectionsSectionProps = {
  /** Full runtime registry, in registry order. */
  usages: readonly ProviderUsage[];
  /** The two configured OpenAI/Codex accounts. */
  codexAccounts: readonly CodexAccountSettings[];
  now: Date;
  enabledIds?: readonly string[];
  setProviderMonitored?: (id: string, value: boolean) => void;
  setCodexAccount?: (id: string, patch: { monitored: boolean }) => void;
  codexRelogin?: CodexAccountReloginController;
  refreshingQuota?: boolean;
};

type ConnectionRow = {
  key: string;
  name: string;
  presentation: ConnectionPresentation;
  sourceLine: string;
  guidance: string[] | null;
};

function codexFallbackName(accountId: string): string {
  return accountId === CODEX_PROVIDER_ID ? "Primary account" : "Second account";
}

function codexDisplayName(account: CodexAccountSettings): string {
  return account.alias.trim() || codexFallbackName(account.accountId);
}

function codexGuidanceInput(
  account: CodexAccountSettings,
  accounts: readonly CodexAccountSettings[],
): CodexGuidanceInput {
  const other = accounts.find((entry) => entry.accountId !== account.accountId);
  return {
    accountId: account.accountId,
    name: codexDisplayName(account),
    codexHome: account.codexHome,
    otherName: other ? codexDisplayName(other) : "the other account",
  };
}

function buildRows(
  usages: readonly ProviderUsage[],
  codexAccounts: readonly CodexAccountSettings[],
  now: Date,
): ConnectionRow[] {
  const rows: ConnectionRow[] = [];
  const seenCodex = new Set<string>();
  let codexInsertAt = -1;
  for (const usage of usages) {
    const presentation = connectionPresentation(usage, now);
    const codexAccount = isCodexProviderId(usage.id)
      ? codexAccounts.find((account) => account.accountId === usage.id)
      : undefined;
    if (isCodexProviderId(usage.id)) seenCodex.add(usage.id);
    rows.push({
      key: usage.id,
      name: codexAccount
        ? "Codex · " + codexDisplayName(codexAccount)
        : shortProviderName(usage),
      presentation,
      sourceLine: connectionSourceLine(usage, presentation, now),
      guidance: connectionGuidance(
        usage.id,
        presentation.state,
        codexAccount ? codexGuidanceInput(codexAccount, codexAccounts) : undefined,
      ),
    });
    if (isCodexProviderId(usage.id)) codexInsertAt = rows.length;
  }
  // A configured Codex account the runtime has not reported (not set up,
  // or its login not yet confirmed by a completed read) still gets a row,
  // so the second account is never silently missing.
  const absent: ConnectionRow[] = [];
  for (const account of codexAccounts) {
    if (seenCodex.has(account.accountId)) continue;
    const state = !isCodexAccountConfigured(account)
      ? "setup"
      : !account.monitored
        ? "paused"
        : "awaiting";
    const presentation = absentAccountPresentation(state);
    absent.push({
      key: account.accountId,
      name: "Codex · " + codexDisplayName(account),
      presentation:
        state === "setup"
          ? { ...presentation, summary: "This account has no Codex home of its own yet." }
          : state === "awaiting"
            ? {
                ...presentation,
                summary:
                  "No completed read has confirmed this account's login yet.",
              }
            : presentation,
      sourceLine: "No reading yet",
      guidance: connectionGuidance(
        account.accountId,
        state,
        codexGuidanceInput(account, codexAccounts),
      ),
    });
  }
  rows.splice(codexInsertAt < 0 ? 0 : codexInsertAt, 0, ...absent);
  return rows;
}

export function ProviderConnectionsSection({
  usages,
  codexAccounts,
  now,
  enabledIds,
  setProviderMonitored,
  setCodexAccount,
  codexRelogin,
  refreshingQuota,
}: ProviderConnectionsSectionProps) {
  const rows = buildRows(usages, codexAccounts, now);
  const isOff = (row: ConnectionRow) =>
    !isCodexProviderId(row.key) && enabledIds && !enabledIds.includes(row.key);
  const off = rows.filter(isOff);
  const active = rows.filter(row => !isOff(row));

  // A successful switch moves the row between lists. Restore keyboard
  // focus only if the removed switch still owned it when the reply arrived.
  const pendingFocus = useRef<HTMLInputElement | null>(null);
  const offSummary = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const previous = pendingFocus.current;
    if (!previous || previous.isConnected) return;
    pendingFocus.current = null;
    if (document.activeElement !== document.body) return;
    const next = document.getElementById(previous.id);
    const group = next?.closest("details");
    (group && !group.open ? offSummary.current : next)?.focus();
  });

  function renderRow(row: ConnectionRow) {
    const account = codexAccounts.find(a => a.accountId === row.key);
    const usage = usages.find(u => u.id === row.key);
    const off = isOff(row);
    const checked = account?.monitored ?? !off;
    const presentation = account && !checked && row.presentation.state !== "setup"
      ? absentAccountPresentation("paused") : row.presentation;
    const headingId = `connection-${row.key.replace(/[^a-z0-9-]/gi, "-")}`;
    const age = row.sourceLine.match(/\(([^()]+ ago)\)$/)?.[1];
    const action = !off && connectionNeedsAction(presentation.state);
    return (
      <li key={row.key} className="provider-connection" data-state={off ? "off" : presentation.state} aria-labelledby={headingId}>
        <div className="provider-connection-head">
          {!off && <span className={`status-dot status-${presentation.tone}`} aria-hidden="true" />}
          <span className="provider-prefs-name" id={headingId} title={row.name}>{row.name}</span>
          {!off && (
            <>
              <span className={`provider-connection-state tone-${presentation.tone}`}>{presentation.label}</span>
              {age && <span className="provider-connection-source" title={row.sourceLine}>{age}</span>}
            </>
          )}
          <label className="provider-prefs-visibility">
            <input id={headingId + "-switch"} type="checkbox" role="switch"
              aria-label={account ? "Monitor the " + codexDisplayName(account) + " OpenAI / Codex account" : "Monitor " + row.name}
              checked={checked}
              disabled={isCodexProviderId(row.key) && !account}
              onChange={event => {
                const monitored = event.target.checked;
                if (account) setCodexAccount?.(row.key, { monitored });
                else {
                  pendingFocus.current = event.currentTarget;
                  setProviderMonitored?.(row.key, monitored);
                }
              }}
            />
          </label>
        </div>
        {!off && usage && codexRelogin && isCodexAuthExpired(usage) ? (
          <CodexReloginControl usage={usage} accounts={codexAccounts} relogin={codexRelogin}
            refreshingQuota={refreshingQuota} compact />
        ) : action && row.guidance ? (
          <>
            <p className="setting-note provider-connection-summary">{presentation.summary}</p>
            <details className="provider-connection-help">
              <summary aria-label={"How to fix " + row.name}>How to fix</summary>
              <ol>{row.guidance.map(step => <li key={step}>{step}</li>)}</ol>
            </details>
          </>
        ) : null}
      </li>
    );
  }

  return (
    <div className="provider-connections" role="group" aria-labelledby="provider-connections-heading">
      <span className="setting-label" id="provider-connections-heading">Tools</span>
      {rows.length === 0 && <p className="providers-prefs-note">No tools yet.</p>}
      <ul className="providers-prefs-list provider-connections-list">{active.map(renderRow)}</ul>
      {off.length > 0 && (
        <details className="tools-off">
          <summary ref={offSummary}>Turned off ({off.length})</summary>
          <ul className="providers-prefs-list">{off.map(renderRow)}</ul>
        </details>
      )}
    </div>
  );
}
