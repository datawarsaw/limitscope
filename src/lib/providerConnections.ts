import type { ProviderUsage } from "../types";
import { formatAge, formatTime } from "./format";
import { claudeLiveFor, isClaudeProviderId } from "./claudeLive";
import {
  baseProviderId,
  CLAUDE_CODE_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  isCodexProviderId,
} from "./providerIds";
import { providerSourceNote, providerStatusPresentation } from "./v03Integration";

export type ConnectionState =
  /** A verified successful current observation. */
  | "connected"
  /** Retained or aged data: the source answered before, not recently. */
  | "stale"
  /** No observation yet, or a success that reported no usable quota. */
  | "awaiting"
  /** The user stopped collection for this account. */
  | "paused"
  /** The local login, key, cache or tool is missing. */
  | "setup"
  /** The stored sign-in expired or the provider rejected it. */
  | "auth"
  /** Several credentials match and none is the proven active one. */
  | "collision"
  | "ambiguous"
  /** A credential exists but could not be read or decoded. */
  | "unreadable"
  /** The server asked for a pause before the next attempt. */
  | "cooldown"
  /** The provider could not be reached (network / timeout). */
  | "transport"
  /** Any other failed attempt (HTTP, schema, entitlement…). */
  | "error"
  /** Deterministic demo data — never a real connection. */
  | "sample";

export type ConnectionTone = "ok" | "stale" | "error" | "unknown";

export type ConnectionPresentation = {
  state: ConnectionState;
  /** Short status label; always text, never color alone. */
  label: string;
  tone: ConnectionTone;
  /** One-sentence explanation of the state. */
  summary: string;
};

const STATE_PRESENTATION: Record<
  ConnectionState,
  { label: string; tone: ConnectionTone; summary: string }
> = {
  connected: {
    label: "Connected",
    tone: "ok",
    summary: "A recent quota reading is available for this account.",
  },
  stale: {
    label: "Awaiting fresh data",
    tone: "stale",
    summary:
      "The last reading is older than its freshness window. A newer observation has not arrived yet.",
  },
  awaiting: {
    label: "Awaiting data",
    tone: "unknown",
    summary: "No usable quota reading has been confirmed for this account yet.",
  },
  paused: {
    label: "Monitoring off",
    tone: "unknown",
    summary: "Collection is stopped; the last reading is frozen and is not current.",
  },
  setup: {
    label: "Setup needed",
    tone: "error",
    summary: "The local sign-in, key or tool this provider reads was not found.",
  },
  auth: {
    label: "Sign-in expired",
    tone: "error",
    summary: "The stored sign-in expired or was rejected by the provider.",
  },
  collision: {
    label: "Shared Codex home",
    tone: "error",
    summary: "Choose a different Codex home for each account.",
  },
  ambiguous: {
    label: "Ambiguous credential",
    tone: "error",
    summary:
      "Several credentials match this tool.",
  },
  unreadable: {
    label: "Credential unreadable",
    tone: "error",
    summary: "A stored credential was found but could not be read.",
  },
  "cooldown": {
    label: "Cooling down",
    tone: "error",
    summary:
      "The provider asked LimitScope to wait. The next attempt runs after its retry window.",
  },
  transport: {
    label: "Connection problem",
    tone: "error",
    summary: "The provider could not be reached on the last attempt.",
  },
  error: {
    label: "Refresh failed",
    tone: "error",
    summary: "The last refresh attempt failed.",
  },
  sample: {
    label: "Sample data",
    tone: "unknown",
    summary: "Deterministic sample data, not a real account.",
  },
};

/** Missing local source: login, key, cache, home folder or tool. */
const SETUP_CODES = new Set([
  "credential_missing",
  "auth_file_missing",
  "not_logged_in",
  "cache_missing",
  "no_account",
  "codex_home_missing",
]);

/** The stored sign-in exists but is no longer accepted. */
const AUTH_CODES = new Set([
  "auth_expired",
  "credential_expired",
  "auth_invalid",
  "auth_failed",
]);

/** A credential exists but could not be read or decoded. */
const UNREADABLE_CODES = new Set([
  "auth_unreadable",
  "credential_unreadable",
  "opencodex_config_unreadable",
  "cache_unreadable",
]);

/** The provider could not be reached at all. */
const TRANSPORT_CODES = new Set([
  "network",
  "network_error",
  "offline",
  "transport_timeout",
  "timeout",
]);

function failureState(usage: ProviderUsage): ConnectionState {
  const code = usage.errorCategory?.trim() ?? "";
  if (code === "codex_home_collision") return "collision";
  if (
    code === "quota_missing" ||
    code === "manual_refresh_required" ||
    code === "statusline_windows_expired"
  ) return "awaiting";
  if (code === "credential_ambiguous") return "ambiguous";
  if (SETUP_CODES.has(code) || code.endsWith("_not_installed")) return "setup";
  if (AUTH_CODES.has(code)) return "auth";
  if (UNREADABLE_CODES.has(code)) return "unreadable";
  if (TRANSPORT_CODES.has(code)) return "transport";
  // A rejected credential that the backend reported only as an HTTP status.
  if (usage.errorHttpStatus === 401) return "auth";
  // Unavailable means the required local source/auth state is absent
  // (runtime contract), even when no finer code travelled with it.
  if (usage.health === "unavailable") return "setup";
  return "error";
}

/**
 * The connection state of one runtime entry. Health is read, never
 * reconstructed; the failure code only refines which failure it is.
 */
export function connectionState(usage: ProviderUsage, now: Date): ConnectionState {
  if (usage.simulated) return "sample";
  if (usage.monitoringPaused) return "paused";
  if (usage.health === "cooldown") return "cooldown";
  if (usage.health === "error" || usage.health === "unavailable") {
    return failureState(usage);
  }
  if (usage.health === "stale") {
    // Claude Code with a live block follows the shared freshness helper, so
    // a healthy idle lane between its 15-30 minute checks is not called
    // stale here while the status surfaces call it "Recent". Without a live
    // block — and for every other provider — the runtime's verdict stands.
    const claudeLive = isClaudeProviderId(usage.id) ? claudeLiveFor(usage) : null;
    if (!claudeLive) return "stale";
  }
  if (usage.health === "unknown" || usage.limits.length === 0) return "awaiting";
  // Success family: reuse the Status view's own verdict, so this surface
  // can never call something connected that the Status view calls stale.
  const status = providerStatusPresentation(usage, now);
  if (status.className === "ok") return "connected";
  if (status.className === "stale") return "stale";
  return "awaiting";
}

export function connectionPresentation(
  usage: ProviderUsage,
  now: Date,
): ConnectionPresentation {
  const state = connectionState(usage, now);
  const base = STATE_PRESENTATION[state];
  let summary = base.summary;
  if (state === "error" && typeof usage.errorHttpStatus === "number") {
    summary = `The last refresh attempt failed (HTTP ${usage.errorHttpStatus}).`;
  }
  return { state, label: base.label, tone: base.tone, summary };
}

/** Presentation of an account the runtime has not reported at all. */
export function absentAccountPresentation(
  state: "setup" | "awaiting" | "paused",
): ConnectionPresentation {
  const base = STATE_PRESENTATION[state];
  return { state, ...base };
}

function validTime(value: string | undefined): string | undefined {
  if (!value || Number.isNaN(Date.parse(value))) return undefined;
  return value;
}

/**
 * One line naming how old the source data is. A connected account names
 * its verification time; every other state reuses the Status view's own
 * source note (last good data, cooldown, stale snapshot), so the age shown
 * here never disagrees with the rest of the app. No per-window freshness.
 */
export function connectionSourceLine(
  usage: ProviderUsage,
  presentation: ConnectionPresentation,
  now: Date,
): string {
  if (presentation.state === "sample") return "Deterministic sample data";
  if (presentation.state === "connected" && baseProviderId(usage.id) !== CLAUDE_CODE_PROVIDER_ID) {
    const at = validTime(usage.sourceUpdatedAt) ?? validTime(usage.checkedAt);
    return at ? `Verified ${formatTime(at)} (${formatAge(at, now)})` : "Verification time unknown";
  }
  if (presentation.state === "paused") {
    const at = validTime(usage.sourceUpdatedAt) ?? validTime(usage.checkedAt);
    return usage.limits.length > 0 && at
      ? `Collection stopped · last reading from ${formatTime(at)} (${formatAge(at, now)})`
      : "Collection stopped · no saved reading";
  }
  if (presentation.state === "stale" && baseProviderId(usage.id) !== CLAUDE_CODE_PROVIDER_ID) {
    const at = validTime(usage.sourceUpdatedAt) ?? (usage.dataFreshness ? undefined : validTime(usage.checkedAt));
    return at ? `Showing data from ${formatTime(at)} (${formatAge(at, now)})` : "Source update time unknown";
  }
  return providerSourceNote(usage, now, { includeAccount: false });
}

/* ------------------------------------------------------------------ */
/* Provider-specific setup guidance                                    */
/* ------------------------------------------------------------------ */

export type CodexGuidanceInput = {
  accountId: string;
  name: string;
  codexHome: string;
  otherName: string;
};

function codexGuidance(state: ConnectionState, codex: CodexGuidanceInput): string[] {
  if (state === "collision") {
    return ["Choose a different folder under OpenAI / Codex accounts below before signing in."];
  }

  const home = codex.codexHome.trim();
  if (!home && codex.accountId !== CODEX_PROVIDER_ID) {
    return [`Set a separate Codex home for ${codex.name} under OpenAI / Codex accounts below before signing in.`];
  }

  const folder = home
    ? `${codex.name} uses this Codex home: ${home}`
    : `${codex.name} uses LimitScope's CODEX_HOME, or %USERPROFILE%\\.codex if unset.`;
  return [
    folder,
    `Confirm that this folder is different from ${codex.otherName}'s Codex home before signing in.`,
    "Use Re-login in Tools when offered. Otherwise, in a new PowerShell window, set CODEX_HOME to the confirmed folder and run codex login --device-auth with the intended account.",
  ];
}

const STATIC_GUIDANCE: Record<string, (state: ConnectionState) => string[]> = {
  zai: (state) => [
    state === "auth"
      ? "Z.ai rejected the stored key. Re-authenticate in ZCode."
      : "Sign in to ZCode with your coding-plan account, or set the ZAI_API_KEY environment variable.",
    "LimitScope reads the existing key; it never creates or changes it.",
  ],
  "opencode-go": (state) => [
    state === "unreadable"
      ? "OpenCodex's config exists but could not be read, so the active OpenCode Go account is unknown. Fix or re-save it in OpenCodex."
      : "Sign in to OpenCode Go in OpenCode (or OpenCodex).",
    "LimitScope reads the existing auth file; it never writes it.",
  ],
  antigravity: () => [
    "Sign in through the OpenCode Antigravity plugin. LimitScope uses the account configured by that plugin.",
    "A cached reading shows its own age; an old cache is never shown as live.",
  ],
  grok: (state) => [
    state === "ambiguous"
      ? "OpenCodex stores several xAI accounts without an active selection. Choose the active account in OpenCodex."
      : state === "auth"
        ? "The stored xAI sign-in expired or was rejected. Re-authenticate xAI in the tool that owns it (Grok CLI, OpenCode or OpenCodex)."
        : "Sign in to xAI with the Grok CLI, OpenCode or OpenCodex.",
    "LimitScope never refreshes or rewrites OAuth tokens.",
  ],
  "qwen-token-plan": () => [
    "Install Node.js and the Bailian CLI (bl), then complete the Bailian console login for the international Token Plan.",
  ],
  "minimax-token-plan": (state) => [
    state === "auth"
      ? "The MiniMax Code session expired or the key was rejected. Sign in to the MiniMax Code CLI again."
      : "Sign in to the MiniMax Code CLI with a Coding Plan, or set the MINIMAX_SUBSCRIPTION_KEY environment variable.",
  ],
  mistral: (state) => [
    state === "ambiguous"
      ? "Windows Credential Manager holds a Mistral Vibe entry, but neither ai.mistral.vibe nor MISTRAL_API_KEY@ai.mistral.vibe is stored under the user name MISTRAL_API_KEY. Save the key again through Mistral Vibe."
      : state === "auth"
        ? "Mistral rejected the stored API key. Save a valid key again through Mistral Vibe."
        : state === "unreadable"
          ? "The Mistral Vibe entry in Windows Credential Manager could not be read. Save the key again through Mistral Vibe."
          : "Set up Mistral Vibe with your API key. It stores the key in Windows Credential Manager as ai.mistral.vibe (user name MISTRAL_API_KEY).",
    "LimitScope only reads that entry. It never writes, moves or migrates it, and it makes no inference call.",
  ],
  opendesign: () => [
    "Manual only: open Plan & balance in Chrome and sign in, then use Refresh in the OpenDesign status panel.",
    "The toolbar refresh skips OpenDesign.",
  ],
  [CLAUDE_CODE_PROVIDER_ID]: () => [
    "Passive source: set up the Claude Code status line from the Claude Code panel in Status. Values arrive after a Claude Code response.",
    "The toolbar refresh reads the local status-line snapshot.",
  ],
};

/**
 * Provider-specific setup guidance.
 */
export function connectionGuidance(
  providerId: string,
  state: ConnectionState,
  codex?: CodexGuidanceInput,
): string[] | null {
  if (state === "sample") return null;
  if (isCodexProviderId(providerId) && codex) return codexGuidance(state, codex);
  const id = baseProviderId(providerId);
  return Object.prototype.hasOwnProperty.call(STATIC_GUIDANCE, id) ? STATIC_GUIDANCE[id](state) : null;
}

/** Offer a collapsed disclosure when the account needs action. */
export function connectionNeedsAction(state: ConnectionState): boolean {
  return (
    state === "collision" ||
    state === "setup" ||
    state === "auth" ||
    state === "ambiguous" ||
    state === "unreadable"
  );
}
