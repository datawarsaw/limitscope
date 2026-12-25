export type LimitWindow = {
  label: string;
  usedPercent: number;
  resetAt?: string;
  /** Source countdown at observation time; never an inferred timestamp. */
  resetText?: string;
  /**
   * RFC-3339 time this window's value was truly observed. Optional on the
   * wire: an older runtime sends none, and the UI then states no age.
   */
  observedAt?: string;
};

/** What the Claude Code live check is doing right now. */
export type ClaudeLiveState = "ok" | "checking" | "backoff" | "unavailable";

/** Where the Claude Code reading the UI shows came from. */
export type ClaudeLiveSource = "server" | "statusline";

/**
 * Claude Code live-check state (claude-code entry only). Everything in it
 * is optional on the wire except `state` and `source`: an older runtime
 * sends no block at all, and the UI then keeps its statusLine-only
 * presentation. `observedAt` is the live check's own observation time and
 * `nextCheckAt` when the runtime plans its next check.
 */
export type ClaudeLiveUsage = {
  state: ClaudeLiveState;
  source: ClaudeLiveSource;
  observedAt?: string;
  nextCheckAt?: string;
};

/**
 * Banked reset-credit observation for the Codex provider (v0.7).
 * Mirrors the Rust CodexResetCredits DTO (src-tauri/src/codex.rs).
 */
export type CodexResetCredits = {
  /** Explicitly reported banked balance. Never "replenishments available now". */
  bankedCredits: number;
  /**
   * Separate applicability field when the backend reports one.
   * Absent means unknown — never zero.
   */
  currentlyApplicable?: number;
  /** Proven nearest expiry from complete same-request details; shares checkedAt. */
  nextCreditExpiresAt?: string;
  /**
   * RFC-3339 UTC time of the observation. Current only within
   * RESET_CREDITS_TTL_MS (see src/lib/resetCredits.ts).
   */
  checkedAt: string;
  /** Provenance; today always "codex-wham-usage". */
  source: "codex-wham-usage";
};

/**
 * ZCode reset-card observation (Z.ai provider only).
 * Mirrors the Rust ZCodeResetStatus DTO (src-tauri/src/zcode_reset.rs).
 *
 * These are specific GRANTS — each card targets one window (five-hour or
 * weekly) and carries its own expiry. Deliberately distinct from the Codex
 * banked-credit balance above: there is no common "available resets" meaning,
 * so the two shapes must never be merged or flattened.
 */
export type ZCodeResetTarget = "fiveHour" | "weekly";

export type ZCodeResetCard = {
  target: ZCodeResetTarget;
  /** RFC-3339 UTC expiry of the grant. Absent when the upstream stamp was
   * missing or implausible — the card itself still counts. */
  expiresAt?: string;
};

export type ZCodeResetStatus = {
  fiveHourCards: ZCodeResetCard[];
  weeklyCards: ZCodeResetCard[];
};

/**
 * One absolute balance bucket under one active ZCode plan/package
 * (Z.ai provider only). Mirrors the Rust ZCodePlanBalance DTO
 * (src-tauri/src/zcode_plans.rs).
 *
 * The pool values are ABSOLUTE upstream counts (e.g. tokens) — deliberately
 * not the monitor endpoint's percentage-only window shape, and never summed
 * across units or plans.
 */
export type ZCodePlanBalance = {
  /** Stable upstream identifiers (diagnostics; never rendered). */
  userPlanId?: string;
  entitlementId?: string;
  bucketId?: string;
  /** Display model for the bucket (capability-derived, else show_name). */
  model?: string;
  /** Upstream meter classification, when reported. */
  meter?: string;
  /** Upstream unit type (e.g. "token", "credit") — rows never merge units. */
  unit?: string;
  /** Absolute pool size (total_units), as reported. */
  limit?: number;
  /** Absolute consumption (used_units), as reported. */
  used?: number;
  /** Absolute remainder (remaining_units), as reported. */
  remaining?: number;
  /** Upstream period (e.g. "one_time", "daily"), when reported. */
  period?: string;
  /** RFC-3339 UTC end of the bucket's current period, when reported. */
  periodEnd?: string;
  /** RFC-3339 UTC bucket expiry, when reported. */
  expiresAt?: string;
};

/** One active ZCode plan/package with its plan-grouped balances. */
export type ZCodePlan = {
  /** Stable upstream identifier (diagnostics; never rendered). */
  planId: string;
  userPlanId?: string;
  /** Upstream display name, display-sanitized by the backend. */
  name?: string;
  /** The raw upstream status that qualified the plan (only active plans
   * are carried — classification is upstream's, never a name heuristic). */
  status: string;
  /** RFC-3339 UTC plan expiry (ends_at), when reported. */
  endsAt?: string;
  balances: ZCodePlanBalance[];
};

/**
 * Supplemental ZCode plan/balance observation (Z.ai entry only). Refreshed
 * passively by the ordinary runtime cycle; the backend strips it once stale
 * and never hydrates it from disk, so anything on the wire is current by
 * construction. Other providers never set this.
 */
export type ZCodePlansObservation = {
  plans: ZCodePlan[];
};

/**
 * Grok Bot (X Premium+) weekly usage observation (Grok entry only).
 * Mirrors the Rust GrokBotUsage DTO (src-tauri/src/cursor_grok_bot.rs).
 *
 * A passive, Cursor-served supplemental pool that is deliberately separate
 * from the xAI billing windows on the same entry: never summed with them,
 * never merged into them, and carrying no history or notification identity
 * of its own. The percentage, reset, and plan label are exactly what the
 * endpoint reported — no absolute weekly limit or remaining amount is
 * invented. Refreshed passively by the ordinary runtime cycle; the backend
 * strips it once stale and never hydrates it from disk.
 */
export type GrokBotUsage = {
  /** The Grok plan label as the endpoint reports it (e.g. "X Premium+"). */
  planName?: string;
  /** The stable plan id (e.g. "x-premium-plus"). Diagnostics-grade. */
  planId?: string;
  /** The underlying Cursor plan name (e.g. "Free"). */
  cursorPlanName?: string;
  /** The weekly usage percentage, as reported. */
  usedPercent: number;
  /** RFC-3339 start of the current weekly period, when reported. */
  periodStart?: string;
  /** RFC-3339 UTC reset of the current weekly period, when reported. */
  resetAt?: string;
  /** The endpoint's own availability verdict, when reported. */
  hasAvailableUsage?: boolean;
  /** The endpoint's explicit on-demand `enabled` flag. Absent stays
   * absent — never assumed true. */
  onDemandEnabled?: boolean;
};

/**
 * Freshness of the underlying source data for providers that surface a
 * cached snapshot (e.g. a local quota cache file) instead of a live fetch.
 * Live providers never set it. "stale" also covers an indeterminate
 * snapshot time: unknown age must never read as fresh.
 */
export type DataFreshness = "fresh" | "stale";

/**
 * One Mistral monthly budget row (Mistral entry only).
 * Mirrors the Rust MistralBudgetRowDto DTO (src-tauri/src/mistral.rs).
 *
 * The Vibe row and the API row are independent: one can be measured while
 * the other is unknown, and they are never merged, summed or converted into
 * each other. Amounts travel as integer cents in the row's own currency,
 * so a consumer can never read one currency's cents as another's.
 */
export type MistralBudgetRow = {
  /** Stable row key: the Vibe row or the API row. */
  key: string;
  /** Display label: "Vibe Budget" or "API Budget". */
  label: string;
  /**
   * Whether this row carries a measured budget. A row that is not available
   * states no percentage and no amount: it is unknown, never zero and never
   * full.
   */
  available: boolean;
  /** ISO currency code exactly as the source reported it (e.g. EUR). */
  currency?: string;
  /** The budget total, in cents. */
  totalCents?: number;
  /** The consumed amount, in cents. */
  usedCents?: number;
  /** The remaining amount, in cents. */
  remainingCents?: number;
  /** The source's own used percentage (0-100). */
  usedPercent?: number;
  /** The source's own reset instant, preserved verbatim. */
  resetAt?: string;
  /**
   * True when the used amount was derived from the percentage and the
   * budget total instead of being reported by the source.
   */
  amountDerived?: boolean;
  /**
   * Why this row is unknown, in a fixed vocabulary: missing, currency,
   * initial_budget, usage_percentage or reset_at.
   */
  unavailableReason?: string;
};

/**
 * The Mistral budget observation (Mistral entry only): both monthly
 * budgets plus the verified plan name.
 *
 * The plan name is present only when the subscription endpoint verified it
 * (e.g. EDU); an unverified plan is absent, never guessed.
 */
export type MistralBudgets = {
  planName?: string;
  /** Both rows, always both, in display order (Vibe first). */
  rows: MistralBudgetRow[];
};

/**
 * Attribution of the shown quota windows to one specific account of a
 * provider. Present only when the provider can prove which account the
 * windows belong to (a stable, display-safe identity — never a secret).
 * Absent means unattributed: the provider could not prove an identity.
 */
export type AccountAttribution = {
  label: string;
  /** Coverage statement for providers that may hold more accounts locally. */
  note?: string;
  /**
   * Stable, storage-safe identity token for partitioning local quota
   * history by account (e.g. `key:3456` — a fingerprint scheme + tail,
   * never secret material). Present only when the attribution is stable
   * enough to key persisted history on; absent attribution keeps a
   * provider's history unpartitioned, exactly as before.
   */
  identity?: string;
};

/**
 * Normalized provider health, computed once by the Rust runtime
 * (src-tauri/src/runtime.rs `ProviderHealth`) and consumed directly by the
 * UI — the frontend never reconstructs health from status/error/freshness
 * fragments. The full contract (definitions, transitions, history and
 * notification eligibility) lives in docs/runtime-status-contract.md.
 *
 * - "live": the current fetch succeeded and the data is within freshness
 *   policy. Never a "last-known" value.
 * - "stale": previously valid data retained for display that freshness
 *   policy no longer considers current (a persisted last-good maps here,
 *   never to live).
 * - "unknown": the provider answered but reported no usable quota windows.
 * - "cooldown": a server-directed cooldown is active, so the provider is
 *   intentionally not fetched; retained data may still be shown.
 * - "error": the current refresh attempt failed; last-good may be retained.
 * - "unavailable": nothing usable can be shown and the required local
 *   source/auth state is absent. Ordinary transient errors are never this.
 */
export type ProviderHealth =
  | "live"
  | "stale"
  | "unknown"
  | "cooldown"
  | "error"
  | "unavailable";

export type ProviderUsage = {
  id: string;
  name: string;
  claudeStatuslineTimes?: {
    receiptAt?: string;
    fiveHourChangedAt?: string;
    sevenDayChangedAt?: string;
    fiveHourConfirmedAt?: string;
  };
  /** Live-check state (Claude Code entry only). Absent on an older runtime:
   * the UI then keeps its statusLine-only presentation. See
   * {@link ClaudeLiveUsage}. */
  claudeLive?: ClaudeLiveUsage;
  /**
   * Provider-specific banked reset-credit observation (v0.7, Codex only).
   * Present only on a fresh, account-bound observation from the Codex usage
   * source. bankedCredits is an explicitly reported balance — never a count
   * of usable replenishments, windows, resets, or history transitions, and
   * it must never be derived from them. Other providers never set this.
   */
  resetCredits?: CodexResetCredits;
  /**
   * ZCode reset-card observation (Z.ai entry only). Refreshed passively by
   * the ordinary runtime cycle; retained by the backend only within its
   * freshness budget. Never present on other providers. No UI consumes this
   * yet — the shape is pinned for a future product decision.
   */
  zcodeResetCards?: ZCodeResetStatus;
  /** ZCode plan/balance observation (Z.ai entry only) — active plans and
   * packages beyond the coding plan, with absolute plan-grouped balances.
   * See {@link ZCodePlansObservation}. */
  zcodePlans?: ZCodePlansObservation;
  /** Grok Bot (X Premium+) weekly usage observation (Grok entry only) — a
   * passive supplemental pool, independent of the xAI billing windows on
   * the same entry. See {@link GrokBotUsage}. */
  grokBot?: GrokBotUsage;
  /** Mistral monthly budget observation (Mistral entry only) — the Vibe and
 * API budgets, each with its own percentage, reset and EUR amount, plus the
 * verified plan name. See {@link MistralBudgets}. */
  mistralBudgets?: MistralBudgets;
  /** True for deterministic demo providers; they never enter history/prediction. */
  simulated?: boolean;
  /** Legacy status vocabulary, derived in Rust from {@link ProviderUsage.health}
   * ("ok" | "stale" | "error" | "unknown"). Kept for wire compatibility;
   * read `health` instead. */
  status: "ok" | "stale" | "error" | "unknown";
  /** Normalized provider health — the single field UI states read. */
  health: ProviderHealth;
  checkedAt: string;
  limits: LimitWindow[];
  /** Account attribution when the provider can prove it; all windows on
   * this usage belong to that one account. Masked and non-secret (see
   * {@link AccountAttribution}); retained unchanged through error/unknown
   * states so the card keeps naming its account. */
  account?: AccountAttribution;
  /**
   * The user-facing alias of the monitored account, when that account
   * carries one (multi-account OpenAI/Codex).
   *
   * Display only: it never appears beside the compact bar's percentages,
   * and the expanded account card is where the account is named.
   */
  accountAlias?: string;
  /**
   * Whether collection for this entry is paused by the user.
   *
   * The runtime stopped polling this account, so its reading is frozen at
   * the last known value. Nothing may read that value as live.
   */
  monitoringPaused?: boolean;
  /**
   * Plan type or subscription tier (e.g. "team", "plus", "pro") explicitly
   * returned by the provider backend. Never guessed or inferred from model names.
   */
  planType?: string;
  /** Present when the last refresh attempt failed; limits may then be stale. */
  error?: string;
  /** Stable failure category (the structured error's `code`) when the entry
   * carries a failure; display-safe — never raw provider response text. */
  errorCategory?: string;
  /** HTTP status of the failed refresh, when the failure came from a
   * non-success response. */
  errorHttpStatus?: number;
  /** Exact timestamp of the cached source snapshot (RFC-3339), when the
   * provider reads one. Absent when the snapshot time is unknown. */
  sourceUpdatedAt?: string;
  /** Freshness of that snapshot; only meaningful together with limits.
   * Independent of health: absent means the provider has no source-snapshot
   * concept (freshness unknown, not stale). */
  dataFreshness?: DataFreshness;
};

/**
 * Structured error payload of the Rust provider commands: a stable `code`,
 * a display-safe `message`, plus retry metadata where the failure class
 * supports it — `httpStatus` (the offending HTTP status of a non-success
 * response) and `transient` (the backend's retry verdict). The shape and
 * the retry-verdict rule live once in `ProviderError`
 * (src-tauri/src/provider_error.rs), shared by the live provider backends.
 */
export type CommandError = {
  code?: string;
  message?: string;
  httpStatus?: number;
  transient?: boolean;
};

/**
 * Health of one prepaid API wallet, mirroring the Rust `WalletHealth`
 * (src-tauri/src/runtime.rs). `live` is a confirmed balance, `stale` is a
 * retained last-good reading, `cooldown` means the upstream rate limit is
 * still in force, `error` is a failed attempt (which may still carry the
 * last-good balance), and `unavailable`/`unknown` mean no balance can be
 * stated at all.
 */
export type WalletHealth =
  | "live"
  | "stale"
  | "cooldown"
  | "error"
  | "unavailable"
  | "unknown";

/**
 * One prepaid API wallet entry from the shared runtime snapshot
 * (src-tauri/src/runtime.rs, `ApiWalletDto`). Deliberately not a provider:
 * a balance is an absolute upstream money amount and is absent — never
 * zero — when no trustworthy reading exists. A real $0.00 balance is a
 * valid, distinct value.
 *
 * `balances` carries one entry per currency. Currencies are never merged,
 * summed or converted: a wallet holding both USD and CNY reports two
 * entries, and a combined total across them is never computed.
 */
export type WalletBalance = {
  /** ISO currency code exactly as the source reported it ("USD", "CNY").
   * Never assumed and never defaulted to USD. */
  currency: string;
  /** The remaining amount in `currency`. Always finite and non-negative. */
  amount: number;
  /** The source's own breakdown of `amount`, when it reports one. Absent
   * means the source states no breakdown — never a zero. */
  granted?: number;
  /** The topped-up part of `amount`, when the source reports one. */
  toppedUp?: number;
};

export type WalletBalanceStatus = "positive_balance" | "payment_required";

export type ApiWallet = {
  id: string;
  name: string;
  health: WalletHealth;
  /** RFC-3339 stamp of the balance observation. A retained last-good value
   * keeps its original stamp; an error without last-good carries none. */
  checkedAt?: string;
  /** The wallet's balances, one entry per currency, in source order. */
  balances?: WalletBalance[];
  /** The source's own "balance sufficient for API calls" verdict, when it
   * reports one. Absent means the source makes no such claim — never false. */
  available?: boolean;
  /** Binary balance status for status-only wallets whose provider exposes no
   * dollar-amount endpoint (Perplexity: "positive_balance" | "payment_required"). */
  balanceStatus?: WalletBalanceStatus;
  /** The single USD amount, when the wallet holds exactly one balance and
   * that balance is in USD.
   *
   * Absent for a wallet in another currency or a multi-currency wallet, so a
   * consumer that only understands USD can never read a CNY amount as if it
   * were dollars, and never sees a converted total. */
  remainingUsd?: number;
  /** Masked credential identity (`key:1234`); binds last-good data to the
   * account that produced it. */
  identity?: string;
  error?: string;
  errorCategory?: string;
  errorHttpStatus?: number;
};

/**
 * Full state of the shared Rust provider runtime (src-tauri/src/runtime.rs),
 * pulled once on attach (`get_runtime_snapshot`) and re-delivered after every
 * completed cycle (`runtime://snapshot`). `seq` is a monotonic snapshot
 * counter: consumers apply a snapshot only when its `seq` is not older than
 * the newest one they applied, which makes the pull-after-subscribe race
 * harmless without a diff protocol.
 */
export type RuntimeSnapshot = {
  disabledProviderIds?: string[];
  seq: number;
  providers: ProviderUsage[];
  /**
   * Prepaid API wallets (Phase 1: OpenRouter). Deliberately separate from
   * `providers`: a wallet has an absolute money balance, no quota windows,
   * no percentages and no reset clocks. The Rust snapshot always serializes
   * this field (an empty array when the runtime has no wallet sources).
   */
  wallets: ApiWallet[];
  /** RFC-3339 completion time of the last cycle with usable data. */
  lastUpdatedAt?: string;
  /** Whether the last completed cycle produced at least one usable source. */
  cycleSucceeded: boolean;
  cycleInFlight: boolean;
  refreshIntervalMinutes: number;
  /**
   * Monotonic revision of the Rust-owned quota history, bumped whenever the
   * runtime actually changed it (a new observation, a prune, an import, a
   * clear). Consumers re-pull `get_history` only when this differs from the
   * revision they last pulled, so the history file is never transferred on
   * unchanged cycles.
   */
  historyRevision: number;
  /**
   * Monotonic revision of the Rust-owned Usage Intelligence plane (v0.8.9),
   * bumped whenever the token-usage store actually changed. Consumers
   * re-pull `get_usage_intelligence` only when this moves.
   */
  usageIntelligenceRevision: number;
  /**
   * The observed identity state of every configured OpenAI/Codex slot.
   *
   * Each slot carries the generation its identity was observed at. The
   * generation advances on every observed change of that slot's identity,
   * including a move away and back, so a consumer can order two captures
   * of the same slot without relying on the global sequence, which also
   * moves for unrelated providers.
   *
   * The identity is null when the slot exists but no local login could be
   * proven. That slot fails closed on its own.
   */
  codexIdentityStates?: CodexIdentityState[];
};

/**
 * The observed identity state of one configured OpenAI/Codex slot.
 */
export type CodexIdentityState = {
  providerId: string;
  generation: number;
  identity: string | null;
};
