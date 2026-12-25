import type { QuotaPrediction } from "./prediction/types";
import { isUsableQuotaWindow, primaryQuotaWindow } from "./quotaStrip";
import { providerStatusPresentation, visiblePrediction } from "./v03Integration";
import { baseProviderId, isCodexAccountScopedId } from "./providerIds";
import { claudeLiveFor, claudeWindowDisplayLabel, isClaudeProviderId } from "./claudeLive";
import type { LimitWindow, ProviderUsage } from "../types";
import {
  quotaPresentation,
  type QuotaPerspective,
} from "./quotaPresentation";
import { CRITICAL_PERCENT, NEAR_LIMIT_PERCENT } from "./thresholds";

/**
 * The window name a surface displays: Claude Code's windows use the shared
 * wording (the weekly pool reads "Weekly", as the floating bar's rows do);
 * every other provider keeps its raw label, trimmed.
 */
export function displayWindowLabel(usage: ProviderUsage, rawLabel: string): string {
  return isClaudeProviderId(usage.id)
    ? claudeWindowDisplayLabel(rawLabel)
    : rawLabel.trim();
}

/**
 * Presentation-only derivations for the v0.5 main-window dashboard: which
 * provider the overview anchors on, what the provider rail shows, and what
 * the "Needs attention" rail may claim. Everything here reads existing
 * runtime snapshots — no window is averaged, summed, or invented, and every
 * quota number shown is a number a provider actually reported.
 */

/** Rail/detail short names for the production providers. The wire names
 * (`usage.name`) are unchanged everywhere else; this is display compaction
 * for the narrow rail only, with a generic fallback for unknown providers. */
const SHORT_NAMES: Readonly<Record<string, string>> = {
  "openai-codex": "Codex",
  "claude-code": "Claude",
  zai: "Z.ai",
  "opencode-go": "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok",
  "qwen-token-plan": "Qwen",
  "minimax-token-plan": "MiniMax",
  mistral: "Mistral",
  opendesign: "OpenDesign",
};

export function shortProviderName(usage: ProviderUsage): string {
  const curated = SHORT_NAMES[baseProviderId(usage.id)];
  if (curated) return withAccountAlias(curated, usage);
  // "OpenAI / Codex" → "Codex"; "Grok (xAI)" → "Grok".
  let name = usage.name;
  const slash = name.lastIndexOf(" / ");
  if (slash !== -1) name = name.slice(slash + 3);
  return withAccountAlias(
    name.replace(/\s*\([^)]*\)\s*$/, "").trim() || usage.name,
    usage,
  );
}

/**
 * A configured account is named by its alias, so two accounts of one
 * provider never collapse into the same label. An account-scoped id
 * without an alias keeps a neutral scope marker — never an initial and
 * never a number.
 */
function withAccountAlias(base: string, usage: ProviderUsage): string {
  if (usage.accountAlias) return base + " · " + usage.accountAlias;
  if (isCodexAccountScopedId(usage.id)) return base + " · secondary account";
  return base;
}

/** Rail-style short name straight from a provider id — for surfaces (the
 * Usage view's trend titles) that hold ids from history, not usages. */
export function shortProviderId(providerId: string): string {
  return SHORT_NAMES[baseProviderId(providerId)] ?? providerId;
}

/** Monogram badge for the rail: the short name's first character. */
export function providerMark(usage: ProviderUsage): string {
  const short = shortProviderName(usage);
  return (short.charAt(0) || usage.name.charAt(0) || "?").toUpperCase();
}

/** One rail entry: everything the navigation surface needs per provider. */
export type ProviderRailEntry = {
  usage: ProviderUsage;
  shortName: string;
  mark: string;
  /** The provider's primary window (highest usable percent), if it has one. */
  primary: LimitWindow | undefined;
  /** Whole percent of the primary window, rounded like every other readout. */
  percent: number | undefined;
};

export function providerRailEntries(
  usages: readonly ProviderUsage[],
): ProviderRailEntry[] {
  const seen = new Set<string>();
  const entries: ProviderRailEntry[] = [];
  for (const usage of usages) {
    if (seen.has(usage.id)) continue;
    seen.add(usage.id);
    const primary = primaryQuotaWindow(usage);
    entries.push({
      usage,
      shortName: shortProviderName(usage),
      mark: providerMark(usage),
      primary,
      percent: primary === undefined ? undefined : Math.round(primary.usedPercent),
    });
  }
  return entries;
}

/**
 * Deterministic default selection: the non-simulated provider whose primary
 * window has the highest usable used percent — the same concept the quota
 * strip uses to answer "who is closest to their limit?". Ties keep the
 * earliest provider in registry order. Providers are never combined, and a
 * provider without a usable window never wins by accident. If no real
 * provider qualifies (dev mock data only), the first usage anchors the view.
 */
export function defaultSelectedProviderId(
  usages: readonly ProviderUsage[],
): string | null {
  let bestId: string | null = null;
  let bestPercent = -1;
  const seen = new Set<string>();
  for (const usage of usages) {
    if (seen.has(usage.id)) continue;
    seen.add(usage.id);
    if (usage.simulated) continue;
    const primary = primaryQuotaWindow(usage);
    if (!primary) continue;
    if (primary.usedPercent > bestPercent) {
      bestPercent = primary.usedPercent;
      bestId = usage.id;
    }
  }
  if (bestId !== null) return bestId;
  const firstReal = usages.find((usage) => !usage.simulated);
  return (firstReal ?? usages[0])?.id ?? null;
}

/** Quota-window severity tones shared by the rail meters and the detail rows. */
export type UsageTone = "calm" | "warn" | "critical";

export function toneFor(percent: number): UsageTone {
  if (percent >= 85) return "critical";
  if (percent >= 65) return "warn";
  return "calm";
}

/** The kinds of things the attention rail may say, most severe first. */
export type AttentionKind =
  | "critical" // primary window at/over 95%
  | "error" // refresh failed
  | "stale" // source data past its freshness threshold
  | "exhaustion" // eligible prediction expects the limit before reset
  | "warn" // primary window at/over 80%
  | "unknown"; // data source unknown

export type AttentionItem = {
  providerId: string;
  /** Short rail name of the provider. */
  providerName: string;
  kind: AttentionKind;
  /** Concise claim, e.g. "96% Weekly credits" or "Source data stale". */
  line: string;
};

const KIND_ORDER: readonly AttentionKind[] = [
  "critical",
  "error",
  "stale",
  "exhaustion",
  "warn",
  "unknown",
];

/** Thresholds for usage-derived attention items (percent of primary window).
 * Sourced from the canonical threshold levels; the rail's own semantics
 * (which item fires when) are unchanged. */
export const ATTENTION_CRITICAL_PERCENT = CRITICAL_PERCENT;
export const ATTENTION_WARN_PERCENT = NEAR_LIMIT_PERCENT;

type AttentionSource = {
  usage: ProviderUsage;
  shortName: string;
  primary: LimitWindow | undefined;
  /** Whole percent of the primary window, rounded for display. */
  percent: number | undefined;
};

/**
 * The attention rail's items: at most one per provider — its most severe
 * condition — derived only from existing runtime state. Simulated providers
 * never appear (a production summary, like the quota strip). Usage thresholds
 * read the provider's primary window; the exhaustion item appears only when
 * the prediction engine's own visibility gate already accepts the prediction
 * (`visiblePrediction`) and it concludes exhaustion lands before the reset.
 */
export function attentionItems(
  usages: readonly ProviderUsage[],
  predictionFor: (
    providerId: string,
    windowLabel: string,
  ) => QuotaPrediction | undefined,
  perspective: QuotaPerspective = "used",
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const seen = new Set<string>();
  for (const entry of providerRailEntries(usages)) {
    const usage = entry.usage;
    if (usage.simulated) continue;
    if (seen.has(usage.id)) continue;
    seen.add(usage.id);

    const source: AttentionSource = {
      usage,
      shortName: entry.shortName,
      primary: entry.primary,
      percent: entry.percent,
    };
    const item = attentionItemFor(source, predictionFor, perspective, now);
    if (item) items.push(item);
  }
  // Stable severity order; registry order is preserved within a kind.
  return items.sort(
    (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
  );
}

function attentionItemFor(
  source: AttentionSource,
  predictionFor: (
    providerId: string,
    windowLabel: string,
  ) => QuotaPrediction | undefined,
  perspective: QuotaPerspective,
  now: Date,
): AttentionItem | null {
  const { usage, shortName, primary, percent } = source;
  const displayPerspective = usage.id === "opendesign" ? "remaining" : perspective;

  // A ≥95% primary window is the loudest displayed fact: the number stays on
  // screen through stale and retained-error states, so it outranks the
  // freshness caveats those states add.
  if (primary !== undefined && percent !== undefined) {
    const windowLabel = displayWindowLabel(usage, primary.label);
    const presentation = quotaPresentation(primary.usedPercent, displayPerspective);
    if (percent >= ATTENTION_CRITICAL_PERCENT) {
      return {
        providerId: usage.id,
        providerName: shortName,
        kind: "critical",
        line: `Critical · ${presentation.label} · ${windowLabel}`,
      };
    }
  }
  // Failure states read the runtime's normalized health directly; each kind
  // names its own honest line under the shared "error" severity.
  if (usage.health === "error" || usage.health === "cooldown" || usage.health === "unavailable") {
    return {
      providerId: usage.id,
      providerName: shortName,
      kind: "error",
      line:
        usage.health === "cooldown"
          ? "Cooldown"
          : usage.health === "unavailable"
            ? "Unavailable"
            : "Refresh failed",
    };
  }
  // Claude Code with a live block follows the shared freshness helper, so a
  // healthy idle lane between its 15-30 minute checks is not flagged stale
  // here while the status surfaces call it "Recent". Without a live block —
  // and for every other provider — the runtime's own verdict stands.
  const claudeLive = isClaudeProviderId(usage.id) ? claudeLiveFor(usage) : null;
  const staleSource = claudeLive
    ? providerStatusPresentation(usage, now).className === "stale"
    : usage.dataFreshness === "stale" || usage.health === "stale";
  if (staleSource) {
    return { providerId: usage.id, providerName: shortName, kind: "stale", line: "Source data stale" };
  }
  if (primary !== undefined && percent !== undefined) {
    // The prediction gate keys on the raw label history records; only the
    // displayed line uses the shared wording.
    const rawLabel = primary.label.trim();
    const windowLabel = displayWindowLabel(usage, primary.label);
    const presentation = quotaPresentation(primary.usedPercent, displayPerspective);
    // The gate wants the raw window percent: the display figure is rounded,
    // and a 99.6% window must still read as <100 while it truly is.
    const prediction = visiblePrediction(
      usage,
      primary.usedPercent,
      predictionFor(usage.id, rawLabel),
    );
    if (prediction?.willExhaustBeforeReset === true) {
      return {
        providerId: usage.id,
        providerName: shortName,
        kind: "exhaustion",
        line: "May reach limit before reset",
      };
    }
    if (percent >= ATTENTION_WARN_PERCENT) {
      return {
        providerId: usage.id,
        providerName: shortName,
        kind: "warn",
        line: `Warning · ${presentation.label} · ${windowLabel}`,
      };
    }
  }
  if (usage.health === "unknown") {
    return { providerId: usage.id, providerName: shortName, kind: "unknown", line: "Data source unknown" };
  }
  return null;
}

/** The valid quota windows of a usage, in the provider's own order. */
export function usableQuotaWindows(
  usage: ProviderUsage,
): LimitWindow[] {
  return usage.limits.filter(isUsableQuotaWindow);
}
