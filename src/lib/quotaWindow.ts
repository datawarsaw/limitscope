import type { LimitWindow } from "../types";

/**
 * A window is usable for the strip when it can be shown as a real number:
 * a labeled window with a finite percentage inside 0–100. Anything else is a
 * malformed window and is ignored rather than displayed, so a broken payload
 * can neither invent a number nor dominate the summary. (The adapters clamp
 * what they receive; this is the strip's own guard against a bad payload.)
 *
 * This predicate lives on its own so provider-specific window rules (see
 * claudeLive.ts) can share it without a dependency loop through quotaStrip.
 * quotaStrip.ts re-exports it unchanged for its existing callers.
 */
export function isUsableQuotaWindow(limit: LimitWindow): boolean {
  return (
    limit.label.trim().length > 0 &&
    Number.isFinite(limit.usedPercent) &&
    limit.usedPercent >= 0 &&
    limit.usedPercent <= 100
  );
}
