import type { ProviderUsage } from "../types";
import { ClaudeRefreshControl } from "./ClaudeRefreshControl";
import { ClaudeStatuslineSetup } from "./ClaudeStatuslineSetup";
import { ClaudeNativeQuota } from "./ClaudeNativeQuota";

/**
 * The Claude Code controls, collapsed into one details element while the
 * runtime reports live checks: the dashboard leads with the data (headline,
 * both windows, the check note) and keeps Ping, the statusLine setup and the
 * manual native read here, below them. A native <details>/<summary> is
 * keyboard accessible on its own, and every control inside works exactly as
 * it does inline.
 *
 * The statusLine setup joins the details only once it has produced data; while
 * no statusLine event has ever arrived the setup still needs the user and the
 * panel renders it visibly instead (see PrimaryQuotaPanel), so an unfinished
 * step never hides behind the summary. Errors stay visible in the panel too.
 */
export function ClaudeMoreOptions({
  usage,
  now,
}: {
  usage: ProviderUsage;
  now: Date;
}) {
  const setupOutstanding = !usage.claudeStatuslineTimes?.receiptAt;
  return (
    <details className="claude-setup claude-more-options">
      <summary>More Claude options</summary>
      <ClaudeRefreshControl live />
      {setupOutstanding ? null : <ClaudeStatuslineSetup live />}
      <ClaudeNativeQuota now={now} live />
    </details>
  );
}
