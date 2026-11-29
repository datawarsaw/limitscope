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
}: ProviderConnectionsSectionProps) {
  const rows = buildRows(usages, codexAccounts, now);

  return (
    <div
      className="provider-connections"
      role="group"
      aria-labelledby="provider-connections-heading"
    >
      <span className="setting-label" id="provider-connections-heading">
        Connections
      </span>
      <p className="providers-prefs-note">
        After updating a sign-in, use Refresh in the toolbar to check eligible providers.
      </p>
      {rows.length === 0 ? (
        <p className="providers-prefs-note">No providers yet.</p>
      ) : (
        <ul className="providers-prefs-list provider-connections-list">
          {rows.map((row) => {
            const { presentation, guidance } = row;
            const headingId = `connection-${row.key.replace(/[^a-z0-9-]/gi, "-")}`;
            return (
              <li
                key={row.key}
                className="provider-connection"
                data-state={presentation.state}
                aria-labelledby={headingId}
              >
                <div className="provider-connection-head">
                  <span
                    className={`status-dot status-${presentation.tone}`}
                    aria-hidden="true"
                  />
                  <span className="provider-prefs-name" id={headingId}>
                    {row.name}
                  </span>
                  <span
                    className={`provider-connection-state tone-${presentation.tone}`}
                  >
                    {presentation.label}
                  </span>
                </div>
                <p className="setting-note provider-connection-summary">
                  {presentation.summary}
                </p>
                <p className="setting-note provider-connection-source">
                  {row.sourceLine}
                </p>
                {guidance ? (
                  <details
                    className="provider-connection-help"
                    open={connectionNeedsAction(presentation.state) || undefined}
                  >
                    <summary>How to connect {row.name}</summary>
                    <ol>
                      {guidance.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
