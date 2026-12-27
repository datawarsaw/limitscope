# Project State

## Identity

- Repository: `datawarsaw/limitscope`.
- Runtime: Windows Tauri desktop app, LimitScope.
- Distribution: signed releases and updater feed in `datawarsaw/limitscope-releases`.

## Current status

- 0.8.58 candidate � hardening and cleanup (2026-12-27). No new features,
  no visual changes. (1) Dependencies updated within semver: rustls
  0.23.49, rustls-webpki 0.103.17, serde_json 1.0.157, url 2.5.9, cookie
  0.18.4, tokio 1.55, webpki-root-certs 1.0.12, rusqlite 0.41.1
  (libsqlite3-sys 0.39.1, SQLite 3.54). cargo audit 19 -> 7 findings; the
  remaining 7 (zbus 5.19.0 Linux-only; zip 4.6.1 x6 from the updater;
  chrono/zbus_names/zvariant unmaintained warnings) are accepted with
  reasons in src-tauri/.cargo/audit.toml and docs/accepted-advisories.md.
  tauri-plugin-updater stays pinned at =2.13.0: adopting 2.14.x (zip 9)
  requires a proven signed update cycle, only allowed with a throwaway key
  pair and a separate product name/identifier, and any install counts as
  don't-install; that proof was not made, and the owner's signing key was
  never read. The zip extraction path is unreachable with the NSIS-exe
  feed (verified in the plugin source: extract() only unzips when the
  downloaded bytes are a ZIP; signature verified before extraction).
  (2) installer-hooks.nsh: the pre-rename migration (old uninstall key,
  InstallLocation redirect, taskkill, UninstallString, old Run value) is
  removed; upgrades from 0.4 or older are no longer supported (release
  notes say so); the same-brand LimitScope autostart reconcile on update
  is kept. Tests rewritten to pin the new contract (brand.test.ts,
  scripts/integration-installer-identity.node.mjs). (3) The locate-ripple
  overlay lifecycle moved into two narrow async Rust commands
  (src-tauri/src/locate_ripple.rs: fixed label prefix, app URL, geometry
  and lifetime validation, Rust-owned self-destruction timer, async
  commands to avoid the WebView2 sync-command deadlock);
  core:webview:allow-create-webview-window and core:window:allow-destroy
  removed from capabilities/floating-quota.json; IPC matrix extended
  (42 commands, 46 allowed, 28 window-scope, 10 unresolved). Ripple
  appearance/behaviour unchanged. (4) One shared bounded HTTP body reader
  (src-tauri/src/http_body.rs, 256 KiB cap, justified in the module doc)
  now used by every provider and wallet response; oversized = structured
  error, never a truncated parse; existing messages unchanged. (5)
  Antigravity cached access token bound to the SHA-256 of its refresh
  credential (account switch never reuses the previous token; hash never
  logged) + tests. (6) CSV export neutralises formula-trigger text cells
  (='+'-'@' tab CR -> apostrophe prefix; numeric column untouched);
  diagnostics.rs and last_good.rs write through durable_file::replace
  (cfg(test) failure-injection hook added; last_good clear() also removes
  .limitscope-*.tmp leftovers); e-mail pattern added to the diagnostics
  sanitizer; child processes (qwen/claude_cli/codex_login) accept only
  absolute paths on local fixed drives (new src-tauri/src/child_process.rs,
  GetDriveTypeW == DRIVE_FIXED; lookup order unchanged), the Node launch
  drops NODE_OPTIONS/NODE_PATH/NODE_EXTRA_CA_CERTS, qwen output is capped
  while reading (concurrent capped reads + kill on oversize); MiniMax
  key-exchange errors scrub the access token. (7) New separate
  .github/workflows/audit.yml (cargo audit + npm audit --omit=dev on PRs
  and pushes to main, contents:read, actions pinned to SHAs, accepted
  advisories in files with reasons; NOT part of the release gate); ci.yml
  actions pinned to SHAs + permissions contents:read; release.yml
  untouched. (8) SECURITY.md version wording generalized; docs/trust.md
  version references updated; 8 working-note docs + 1 screenshot deleted
  (observed-reads fact moved into docs/claude-native-cli-trust.md first);
  local user/worktree paths neutralised in the files that stay.
  Version surfaces bumped to 0.8.58 (package.json, package-lock.json,
  tauri.conf.json, Cargo.toml, Cargo.lock). See
  [release notes](../docs/release-notes-v0.8.58.md).

- 0.8.57 candidate — One shared tick, fast tick while limits move, reading
  age on every floating card. (1) Claude's native CLI read now starts only
  inside a ~30 s read slot opened by every shared cycle (scheduled, manual,
  wake, reset wake, reconnect); the idle slowdown (15/30 min) and the
  high-usage interval are deleted — the shared tick is the cadence. Review
  A1 added the CLI cache-lifetime gate: a regular read also waits for
  `last_server_fetch_s + CLI_CACHE_LIFETIME_S` (340 s; measured live
  2026-12-25 — true fetches at cache ages 301.0/332.6 s, replays up to
  334.5 s — kept in the constant's comment, future-skew filter kept), so a
  read inside the gate would only replay the cache. Result: Claude reads
  every SECOND tick (10 min) at the resting 5 min pace and every THIRD tick
  (6 min) at the 2 min fast pace; a replay keeps only the normal 5 min
  floor and never moves the anchor; one-shot events (reset+60 s, resume+60 s)
  keep their own eligibility (safety limits only, never the gate); an
  external fetch moves the gate. Hard limits unchanged: 5-min floor since
  last attempt, 12 starts/rolling hour, backoff steps, unavailable retry,
  persisted schedule state, switch-off checks, never a second concurrent
  read. `claude_live_lane.rs` (`open_read_slot`/`SlotPlan`,
  `native_read_decision`, `next_start_at_s` without a cadence term,
  `regular_cache_gate_at_s`, `next_check_at_s` = first expected shared tick
  at or after eligibility incl. the gate) + `claude_live_runtime.rs` +
  `runtime.rs` (`open_claude_read_slot` at the top of every `run_cycle`,
  precise DueAt wakeup via the snapshot emitter). (2) New `src-tauri/src/pace.rs`: resting
  pace = the Auto-refresh setting; when it is 5 min and any monitored
  window's usedPercent rises vs the previous reading of the same account,
  window and reset period, the shared tick runs every 2 min until 10 min
  quiet; settings 1/15/30 never change; any 429/cooldown answer blocks the
  fast tick for 30 min; mid-interval movement pulls the deadline forward to
  2 min after the last cycle start, never sooner. Review A2: the reset-period
  comparison uses the project's shared `SAME_WINDOW_TOLERANCE_S` (300 s,
  imported from `claude_statusline`, no new variant) — both stamps missing =
  same period; a restated reset shifted 1-300 s still counts, a real reset
  or correction never does. Measured on a read-only temp copy of the live
  quota-history (copy deleted after): within one period the reset_at string
  differs in 18.6% of openai-codex, 18.9% of openai-codex:secondary and 6.1%
  of antigravity consecutive pairs (shifts 1-300 s, max exactly at the
  tolerance), 0% for claude-code; replaying the last 24 h through the new
  detector would have run the fast pace 13.1 h of 24 h (54.5%, upper bound —
  no 429 data in history for the 30-min block). History cap per window
  raised 500 -> 800 (`QUOTA_HISTORY_MAX_PER_WINDOW`) so 24 h of 2-min ticks
  fit; worst-case history file ~1.4 MB -> ~2 MB; docs/history-contract.md
  and docs/local-data-controls-v0.7.md updated. Usage-intelligence scan
  stays incremental (cursor-based). (3) `FloatingProviderPopover` only: the
  LAST line of every card is "Updated N min ago" (`.fq-popover-note`,
  `formatReadingAge`, amber `.is-degraded` when statusClass is stale, no
  line when no valid time, plain text not a live region, keeps counting via
  the parent clock). Claude uses the OLDER of the shown windows'
  `observedAt`, falling back to the live block's `observedAt` then the
  entry's (review A3; `cardReadingObservedAt` in `src/lib/floatingQuota.ts`);
  per-row ages dropped on this card. Replaces "Checked <time>" and Claude's
  next-check lines here; `popoverCardNote` (`src/lib/v03Integration.ts`)
  keeps reason-only notes (no times) so no age is stated twice. Dashboard,
  wallets popover and bar unchanged. Simulation tests (fake clock, real
  decision functions, cache model incl.): 24 h at 5-min ticks with 0-2 s
  jitter and 3-20 s reads — 144/288 ticks read (every second tick),
  144/144 every-second-tick opportunities true fetches, 0 replays, min gap
  598 s, max 12/rolling hour; 6 h at 2-min ticks — 60/180 reads (every third
  tick), 60/60 opportunities true fetches, 0 replays, max start drift 1 s
  (never past the 30 s slot); pace 5->2->5 with the 30-min rate-limit block;
  backoff/unavailable win over the slot; the gate holds regular reads while
  one-shots keep their own eligibility. Runtime-level 24 h sims: normal day
  109 starts (every second cycle + one-shots), min gap 300 s, max 7/hr. S8 fingerprints in
  `scripts/verify-release-integrity.mjs` updated for the reviewed
  `claude_live_lane.rs` / `claude_live_runtime.rs` changes (the documented
  reviewed-graph update; the minisign trust root is untouched). Version
  surfaces bumped to 0.8.57 (package.json, package-lock.json,
  tauri.conf.json, Cargo.toml, Cargo.lock). See
  [release notes](../docs/release-notes-v0.8.57.md).

- 0.8.56 candidate — Startup race fix. Owner report on 0.8.55 (Settings):
  "state not managed for field `handle` on command `set_refresh_interval`.
  You must call `.manage()` before using this command." Cause (confirmed in
  tauri 2.12.0 src/app.rs, fn setup): Tauri builds every config window with
  create=true BEFORE calling our .setup() hook; while the second window is
  created, WebView2 pumps messages, so the first webview can invoke commands
  before main.rs runs runtime::start + app.manage(runtime_handle). Every
  command using State<RuntimeHandle> is exposed, and the
  FLOATING_VISIBLE_EVENT listener has the same problem. Fix: both windows
  carry `"create": false` in tauri.conf.json; main.rs setup now runs
  runtime::start + manage, then menu/FloatingTrayItem/tray, then the
  FLOATING_VISIBLE_EVENT listener, THEN builds all config windows via
  `tauri::WebviewWindowBuilder::from_config(app.handle(), config)?.build()?`
  in config order (main, floating-quota) through the new
  `build_config_windows` helper, then show_main_window unless start_hidden.
  Errors propagate with `?`; no retries, no frontend message-hiding. New
  guard `src/startupRaceGuard.test.ts` pins create:false on both windows and
  the source order (manage + listener before build_config_windows).
  Version surfaces bumped to 0.8.56 (package.json, package-lock.json,
  tauri.conf.json, Cargo.toml, Cargo.lock). See
  [release notes](../docs/release-notes-v0.8.56.md).

- 0.8.55 candidate — Use-first flame hops instead of disappearing. The old
  rule (usable weekly >= 15 AND reset within 72h, plus sticky-eligibility
  memory in localStorage) left no winner when the suggested account was
  exhausted and every other account's reset was beyond 72h — the flame
  vanished. The new rule in `src/lib/useFirst.ts`: a pool is a candidate
  when usable weekly >= 1, its weekly reset is in the future or absent, and
  its short window is available. The 72h horizon, the 15% minimum and the
  whole sticky memory (localStorage key `limitscope:use-first:sticky:v1`,
  store helpers, `clearUseFirstMemory`) are removed; `computeUseFirst` is
  truly pure. Only monitoringPaused and health "unavailable" are excluded;
  health "error", health "cooldown", usage.error and stale readings all
  carry retained last-good windows and fall to Tier 2 (fallback, not
  excluded). Antigravity's Claude pool is Tier 1 when Gemini Weekly has
  usable < 1. Ordering: tier first, then earliest weekly reset (no reset
  sorts last), then within 10min ties a FIXED account order decides (no
  usable comparison — cannot flap): secondary, claude-code, antigravity
  Gemini, antigravity Claude, main Codex LAST. `UseFirstResult.weeklyResetAt`
  is null whenever the reset is absent or unparseable; new `resetsSoonest`
  field (true only when the winner's reset is no later than every other
  non-excluded usable pool's, 10min tolerance, including 5-hour-paused ones).
  Card note tails: "Resets soonest…" only when resetsSoonest && usable >= 15;
  "Finish the last N%…" only when usable < 15 && reset time exists;
  otherwise no tail. Dev fixtures: use-first-none (all exhausted),
  use-first-reserve (main at 5% left, nothing else usable), use-first-hop
  (Antigravity exhausted in both families, others at 60%). Version surfaces
  bumped to 0.8.55 (package.json, package-lock.json, tauri.conf.json,
  Cargo.toml, Cargo.lock). See
  [release notes](../docs/release-notes-v0.8.55.md).

- 0.8.54 candidate — Use-first flame on the resting bar, one-line
  Antigravity card. (1) Resting dock flame: when the bar is docked to the
  top edge and resting, the use-first winner carries the same violet flame
  (#A78BFA, `UseFirstFlame`) at 10px in the empty space left of its meter —
  right edge 4px left of the meter's left edge, vertically centred on the
  3px meter (top 2.5px in the 16px strip). Position is the pure helper
  `dockUseFirstFlameRect` next to `dockMeterRects` in
  `src/lib/floatingQuota.ts`; the winner comes from the one `useUseFirst`
  result `FloatingQuotaWindow` already computes, passed down to
  `FloatingDockStrip` (never recomputed). Meters, separators, wallet dot,
  16px height and drag region are pixel-identical; the flame is aria-hidden,
  pointer-events none, fades with the strip on reveal, no animation of its
  own; the winner's progressbar aria-label gains ", use first". Geometry
  tests pin no collision with separators, meters or the wallet dot at
  1, 6, 7 and 9 providers, with and without a wallet (28px inset from 7
  providers on). (2) Antigravity detail card widened to 344px
  (`ANTIGRAVITY_DETAIL_CARD_WIDTH`, `detailCardWidth` in floatingQuota.ts;
  every other card stays at `DETAIL_CARD_WIDTH` 300px) so its four family
  rows (Gemini Weekly, Gemini, Claude Weekly, Claude) each read on ONE line
  ("100% remaining · resets in 23h 59m") with `white-space: nowrap` on
  `.fq-popover.is-wide .fq-window-line`; when the window is narrower than
  the card, `min(344px, 100%)` shrinks it and an `@container` fallback
  restores normal wrapping. The alignment clamp in `FloatingQuotaBar` now
  uses `detailCardWidth(activeId)` instead of a fixed 300px, so the wide
  card never leaves the window at the right edge; the ResizeObserver card
  height measurement follows the width change. Version surfaces bumped to
  0.8.54 (package.json, package-lock.json, tauri.conf.json, Cargo.toml,
  Cargo.lock — Rust version only). See
  [release notes](../docs/release-notes-v0.8.54.md).

- 0.8.53 candidate — Use-first flame: at most one account on the floating
  bar carries a small violet flame (#A78BFA) next to its percentage, marking
  the subscription to burn down first because quota is left and its weekly
  reset is near. Pure module `src/lib/useFirst.ts` (injected `now`) considers
  only openai-codex (main, 5pt reserve in both windows), openai-codex:secondary,
  claude-code, and antigravity (two independent pools: Gemini Weekly + Gemini,
  Claude Weekly + Claude). A pool qualifies when its weekly reset is within
  72h and usable weekly >= 15; once qualified it stays eligible for that same
  weekly window (5min reset tolerance) until usable < 1, remembered as pool
  key + reset time in localStorage with safe parsing and in-memory fallback.
  An exhausted 5-hour window only pauses a pool. Fresh readings only (error,
  unavailable, paused, stale excluded; Claude uses the shared claudeLive
  freshness helper). Winner: earliest weekly reset; ties within 10min break
  on larger usable, then fixed account order. Hook recomputes on snapshot
  changes and at most once a minute, with no idle re-renders. UI: 12px flame
  in `.fq-readout` (aria-hidden, `--use-first` token), ", use first" in the
  accessible name, one detail-card note line on the winner only. Dev fixtures:
  use-first, use-first-5h-out, use-first-reserve, use-first-none,
  use-first-antigravity, use-first-nine. See
  [release notes](../docs/release-notes-v0.8.53.md).

- 0.8.52 candidate — Claude Code back to one Weekly number on the floating
  bar: the v0.8.51 presentation change (5-hour lead, "5h"/"7d" window tag,
  second meter, rolling number, checking pulse) is reverted, so the bar leads
  with the weekly allowance like every other provider (5-hour fallback when no
  usable weekly window exists; a not-started 5-hour window is never shown as a
  reading). The live engine, adaptive schedule, merge, freshness labels,
  detail-card age and next-check lines, and the More Claude options panel are
  unchanged from 0.8.51; the dashboard rail and headline panel select the
  window with the shared most-depleted rule again. Version surfaces bumped to
  0.8.52; automatic updates unchanged. See
  [release notes](../docs/release-notes-v0.8.52.md).

- 0.8.51 candidate (2026-12-25) — Live Claude Code limits: Rust `RuntimeCore`
  owns one `ClaudeLiveEngine` (injected clock, source reader, native reader)
  that merges the passive statusLine store with the single `cachedUsageUtilization`
  key of `%USERPROFILE%\.claude.json` and runs adaptive control-only `get_usage`
  checks through the verified Windows `claude.exe` (about 6m active / 16m first idle
  hour / 31m idle — the nominal 5/15/30m plus a 60s margin, because Claude Code
  keeps its own copy of the readings for 5 minutes or a little longer, measured
  live; <=11m at >=80%; 5m floor; 12/hr cap;
  10/20/40/60m backoff measured from last attempt; 60m retry when unavailable;
  one-shot reset+60s and resume+60s reads). Review fixes on top of a0df807:
  scheduling state (last attempt, last-hour starts, backoff level, unmoved
  counter, unavailable flag) persists in `claude-live-schedule-v1.json` via
  `durable_file` outside locks, the start is persisted before `claude.exe`
  launches, and future-dated values (>5min ahead) are ignored so a wrong clock
  cannot block checks; lane history/notifications now go through
  `admit_observations` (suspicious-drop hold) on blocking threads; a prepare
  panic after `record_start` recovers and publishes the final state; the tool
  switch is re-checked inside the blocking call right before launch; Claude
  Code never borrows another window's reset for the countdown; S8 exempts a
  test file only when proven included under `#[cfg(test)]` and requires the
  single `runtime.rs` mention inside `production_claude_live_engine`. UI led
  floating/summary surfaces with the 5-hour window (weekly takeover at >=80%
  and higher than 5h) — reverted in 0.8.52, which leads with the weekly
  window like every other provider — displays per-window observation ages and honest
  live/backoff notes, and collapses secondary Claude controls under More
  Claude options. S8 enforces exactly one reviewed `refresh_native_blocking`
  call site in `runtime.rs` with recursive audit and updated fingerprints.
  Local live check exercised the real engine against the local `.claude.json`
  with 8 real control-only `get_usage` reads at targeted cache ages: 2 true
  fetches (301.0s, 332.6s), 6 replays (up to 334.5s), no errors, percentages
  unmoved; full multi-provider live diagnostic and installer verification were
  not run. See [release notes](../docs/release-notes-v0.8.51.md).

- 0.8.50 (released on `main`, `679a3c8`) — Rust owns tool switches. Qwen Token Plan, MiniMax Token
  Plan and Z.ai default off. Tools consolidates setup and Codex re-login.
  Includes rolling reset and alert fixes, idle render suppression and MIC-310.
  Fixture QA only for the UI. Live accounts and installation remain unverified.

- Perplexity binary balance status (v0.8.49, 2026-12-22): upgrades the
  Perplexity wallet entry from a disabled placeholder to a passive binary
  status wallet (`positive_balance` / `payment_required`) read from
  `%APPDATA%\com.ratelimits.desktop\perplexity-status-v1.json` (populated by
  `scripts/perplexity-mcp-observer.mjs`, zero network polling, zero spend,
  SHA-256 credential-bound). Renders minimally inside the expanded API Wallets
  card with green `Positive balance` or red `Payment required`, no Refresh
  action, and no changes to the floating bar / notch. See the
  [release notes](../docs/release-notes-v0.8.49.md) and
  [wallet configuration notes](../docs/wallet-configuration-v0.8.17.md).

- Perplexity API Wallet placeholder (v0.8.48, 2026-12-22): registers
  `perplexity` in `production_wallets()` and `walletPreferences.ts` as a
  disabled-by-default placeholder on the same offline, fail-closed contract as
  OpenAI, with both switches disabled and an explanation in `Settings →
  Providers & Wallets → API Wallets`. No network polling, credential access,
  web scraping, or balance estimation is performed. See the
  [release notes](../docs/release-notes-v0.8.48.md) and
  [wallet configuration notes](../docs/wallet-configuration-v0.8.17.md).

- Claude native quota CLI trust (v0.8.47 candidate, 2026-12-20): the exact
  2.1.330 size and hash pin is replaced by local-volume, stable file-ID,
  Authenticode, publisher and handle-bound PE version-resource verification
  tied to the launched process, so Claude Code upgrades keep working. One live
  control-only read with Claude Code 2.1.351 passed. Independent backend review
  and the S8 fingerprint update (`claude_native` `121f041a…`, `claude_native_windows`
  `fd2f3bf3…`, candidate-mode S8 PASS without bypass) are complete. Human
  Acceptance of the packaged app is not recorded. See the
  [release notes](../docs/release-notes-v0.8.47.md), the
  [executable trust contract](../docs/claude-native-cli-trust.md).

- Codex Re-login: v0.8.45 is released (2026-12-19). The v0.8.46 candidate
  hardens it: homes are compared by filesystem identity, a Codex home cannot
  change during a login, and a login ends with LimitScope. No real login is
  recorded as verified. See [release notes](../docs/release-notes-v0.8.46.md)
  and the [re-login contract](../docs/codex-relogin-contract.md).

- Claude native quota v0.8.44 candidate (2026-11-30): an opt-in manual read
  from the verified Windows x64 Claude Code 2.1.330 binary. The Claude detail
  panel retains the response only while open, presents each window through its
  reset and labels receipt time separately from the unknown server measurement
  time. The native read has no statusLine account binding or runtime history.
  The two observed control-only responses are recorded in the
  [executable trust contract](../docs/claude-native-cli-trust.md); the
  candidate's delivery status is recorded in the release notes.

- Codex Reset Bank expiration (2026-11-17): local implementation candidate
  adds one optional same-request details GET through the existing Rust HTTP
  client, with a 5-second deadline and bounded body/list. WHAM usage remains
  sole count/applicability authority. Only a complete identity-bound list can
  supply `nextCreditExpiresAt`; unknown details preserve `Expiry not reported`.
  This internal endpoint is optional and has no external API guarantee. No
  persistence, App Server runtime, redemption, compact-bar or release changes.
  See `docs/codex-reset-credits-v0.7.md`; exact local commit and validation are
  in `docs/HANDOFF-codex-reset-expiration-candidate.md` in the candidate worktree.
  Independent review, Human Acceptance and release remain separate gates.

- Release pipeline trust isolation is a local, unreleased candidate: validation
  runs on a separate runner without release secrets or shared artifacts/caches;
  the release runner checks the exact source and lockfiles, builds with locked
  Cargo resolution, and requires cryptographic updater-signature verification
  before draft activation. Build-time dependencies and the signing runner remain
  trusted; test isolation does not establish that tinypool is non-exploitable.
  Dependency findings are not accepted. Release remains HOLD; Human Acceptance
  remains accepted and unchanged. See `docs/ci-and-release.md`.

- npm dependency remediation (2026-10-30, local, not released): npm 12
  lifecycle policy approves only `esbuild@0.21.5`; lockfile updates remove
  the `source-map-js` and `undici` advisories. Six dev-dependency packages
  remain flagged, including critical and high findings requiring explicit
  remediation or disposition. See `docs/npm-dependency-remediation-v0.8.24.md`.
  Release remains HOLD; Human Acceptance is unchanged.

- 0.8.24 release-blocking reliability and IPC remediation (local work,
  not released): OpenCode bounded scans commit the backlog diagnostic with
  the batch and cursor, and revalidate coverage after restart. Preference
  reset reconciles independently persisted settings after failures and marks
  values that cannot be verified; refresh interval writes are ordered with
  reset and failed startup handoff preserves the saved choice. Cache deletion
  errors propagate, and new
  Codex account settings reject colliding homes. Tauri application ACLs
  restrict sensitive commands by window; dispatch was exercised with Tauri
  2.12.0 MockRuntime, not a native WebView2 session. Existing conflicting
  account files are not migrated. Release remains HOLD and the existing Human
  Acceptance record is unchanged. The previous intermittent parallel Grok
  Bot test issue remains known; a separate serial test of Codex identity
  failed once and passed on isolated and full-suite retry.

- Final 0.8.24 reliability remediation (local source candidate, not released):
  Usage Intelligence retention runs independently of source scans, bounded
  ZCode batches persist their coverage state with their cursor, and failed
  preference writes restore the last known settings and cache. Unsupported
  account schema versions are reported without rewriting the existing file.
  On restart, a previously healthy ZCode cursor is reported as uncertain
  until a fresh scan is successfully persisted. This prevents an unrecordable
  failed write from making an older complete verdict appear current; the
  stored cursor and historical events are preserved without a schema change.
  The full parallel Rust suite exposed an intermittent unrelated Grok Bot
  scan-slot test failure; the isolated test and serial suite passed.
  The modified code requires subsequent technical review. Release remains
  HOLD; existing Human Acceptance records are unchanged.

- Reliability remediation (2026-10-29, local source candidate, not released):
  `codex/settings-persistence-hotfix` now includes ordered durable stores,
  generation-fenced background Usage Intelligence, capacity-safe cursors,
  non-destructive recovery, in-memory SQLite snapshots, Rust-owned operational
  settings, complete-credential account fingerprints, native export grants and
  draft-first release publication. Qwen quota stays visible, but new history and
  prediction attribution are disabled until a trustworthy identity exists.
  See `docs/reliability-remediation-contract.md`; final candidate/evidence are in
  ignored `artifacts/reliability-remediation/HANDOFF.md` in the same worktree.
  The earlier 0.8.24 installer/signature below are superseded for the changed
  source and remain untouched. Installed 0.8.23 and live data are unchanged.
  Runtime implementation: `02eab88cddc83c6bbcb1a2f5afd0c60eb28bb91d`;
  publication implementation: `80029088c9ee60797396eedf073fa742ccc6c2e4`.
  Local validation: 1090 Rust PASS / 18 live ignored, 1414 frontend PASS,
  production build and cargo check PASS. Global formatting remains non-clean.
  Independent exact-head review and Human Acceptance remain separate gates.

- v0.8.24 local release preparation (2026-10-29): reuse
  a local worktree (path withheld), branch
  `codex/settings-persistence-hotfix`, from hotfix
  `1d6c96a03d7559ff48740633c68a416e260541f3` and parent Settings Redesign
  candidate `10e7325b1f4636fc82ce1e8859053bdcf4739dfd`. The five canonical
  version files now identify 0.8.24; see `docs/release-notes-v0.8.24.md`.
  Local build, integrity evidence and installation/rollback handoff belong
  under the ignored `artifacts/release-v0.8.24/` directory in that worktree.
  This entry records preparation, not a successful build or delivery;
  consult its local verification report for the observed packaging result.
  Installed 0.8.23, live profile, credentials, recovery evidence and public
  distribution are outside the mutation scope. Hotfix Human Acceptance,
  native 0.8.24 validation and installation authorization remain pending.

- Settings persistence hotfix (2026-10-29, not released): branch
  `codex/settings-persistence-hotfix`, worktree
  a local worktree (path withheld), is based on
  the clean v0.8.23 candidate `10e7325b1f4636fc82ce1e8859053bdcf4739dfd`.
  Account configuration and Usage Intelligence opt-in are read from Rust
  on WebView initialization; cached/default values no longer invoke their
  Rust setters on attach or storage events. Explicit changes still use
  the existing setters. This does not restore overwritten configuration,
  alter account isolation or modify the installed app. That implementation commit included no version bump,
  installer, signing, publication or installation; local 0.8.24 release
  preparation is recorded separately above. Human
  Acceptance remains pending. See section 8 of
  `docs/settings-persistence-contract-v0.6.md` for the cause, regression
  coverage and compatibility limits.

- Settings redesign candidate (not released): branch `codex/settings-redesign`
  is based on `v0.8.22` (`956fdadb4ac4f481c76da587dcca386a41d3ff7a`).
  Settings now uses General, Providers & Wallets, and Data & Privacy sections.
  Provider switches control floating-bar visibility, while existing wallet and
  Codex account monitoring remain separate. Human Acceptance is pending.

- v0.8.16 released: the combined floating-experience, monitor-recovery,
  DeepSeek-wallet and MiniMax-quota work is on `main`. Release commit
  `c597bc1f318bc9227bc64b48087b61ecb89dd31b`, annotated tag `v0.8.16`, published
  in `datawarsaw/limitscope-releases` as the live stable release. See
  `docs/release-verification-v0.8.16.md`.
- v0.8.15 released: API Wallets Phase 1 (OpenRouter prepaid balance) is on
  `main`. Release commit `c048d9ac0b1ec0c9e43ff44ec929ed08d8a9809c`, annotated
  tag `v0.8.15`, published in `datawarsaw/limitscope-releases` as the live
  stable release. See `docs/release-verification-v0.8.15.md`.
- v0.8.14 released: OpenDesign is a standard provider on `main`. Release
  commit `d640f052762e409461746b6ee7e2538c641a3b77`, annotated tag `v0.8.14`,
  published in `datawarsaw/limitscope-releases`. See
  `docs/release-verification-v0.8.14.md`.
- API Wallets Phase 1 merged as PR #18, merge commit
  `feaff647f8f6fd6c3ad0115129c4a6a614464311`.
- The combined v0.8.16 candidate merged as PR #19, merge commit
  `0a984dced406933007b4074fad1529c4d60dd629`, carrying the identical tree of
  the accepted candidate `404ad731847ab0c95c6518b8a36ce8012788d70a`.
- Technical baseline for the release: `0a984dced406933007b4074fad1529c4d60dd629`.
- Maintenance candidate (not released): branch
  `codex/maintenance-reset7d-horizon-minimax-authstore`, worktree
  a local worktree (path withheld), based on `origin/main`
  `54546d255b44bbf04600c446fc31423f05cb65a7`. It carries the 7-day reset
  horizon correction and the MiniMax `AuthStore` redaction as two separate
  commits. No version surface, release manifest or tag is touched.
- A historical dirty checkout outside this repository is outside the mutation scope.
- Multi-account OpenAI/Codex candidate (not released): branch
  `codex/floating-island-d`, worktree
  a local worktree (path withheld), based on `origin/main`
  `32397dd3cf7c66df4a4c7b55607899fb70769f43`. It implements the accepted
  "D — Complete Floating Island" design and adds two independently
  monitored OpenAI/Codex accounts. The compact bar carries no account
  marker; the expanded card names the account. No merge, push, release or
  version surface is touched. See `docs/codex-multi-account.md` and
  `docs/floating-island-design-d-comparison.md`.
- Secondary-result attribution correction (2026-10-28): the Codex normalizer
  now takes the registered account kind instead of hard-coding the primary
  provider id. This fixes duplicate `openai-codex` success entries while
  preserving `openai-codex:secondary` through retained failures and snapshot
  publication. The bounded fix continues the accepted `d56571b0` candidate
  on the same feature branch; the installed application is unchanged.
  See the production-path trace and regression scope in
  `docs/codex-multi-account.md`. Authenticated two-account verification remains
  an operator-owned release check; deterministic fixtures do not establish it.

- Codex user isolation work in progress (2026-10-28, not accepted or released):
  the candidate uses a user/workspace binding and invalidates legacy Codex
  ownership records. The Codex ownership fence is now per slot: each slot
  carries its own session generation, and the global snapshot sequence no
  longer decides Codex ownership, so an unrelated provider can no longer
  suppress valid Codex history or a valid identity update. A slot whose
  login cannot be proven fails closed for that slot only; a foreign last-good
  entry is dropped from memory and from disk; the frontend orders every
  Codex slot by that slot's own generation. The documented guarantee is the
  LAST SESSION OBSERVED BY LIMITSCOPE - not atomic coordination with the
  externally modified Codex authentication file. Human Acceptance and live
  two-account verification remain pending.

- Removed-slot P1 correction (2026-10-28, staged candidate): the frontend
  retains a per-slot retirement boundary that rejects delayed snapshots at
  the removed generation, and the runtime gives a re-added slot a newer
  generation even for the same user. Active same-generation refreshes and
  other slots keep their behavior. Hook and runtime regressions reproduced
  both failures before the correction. See `docs/codex-multi-account.md`.

## Architecture and boundaries

- Rust owns provider collection, normalized status and runtime snapshot fan-out.
  The dashboard and floating window consume the same provider entries.
- OpenDesign `opendesign` is appended after Qwen in registry order. Its only
  collection path is explicit, read-only Chrome UIA refresh. Automatic cycles
  read process-local cached results and never drive browser interaction.
- The two independent windows are `5-hour` and `7-day`; floating primary is
  `7-day`. Optional `resetText` preserves source-relative text. No absolute
  reset is invented. See `docs/opendesign-provider.md`.
- Existing providers, ZCode Reset Cards, OpenCode Go and signing infrastructure
  retain their established behavior. Z.ai `unexpected_response` is out of scope.
- The reset plausibility table (Lane B) gives the `7-day` label class the
  weekly 15-day horizon. `7-day` is the weekly class under a second
  spelling — OpenDesign's long-term allowance and Codex's humanized
  7-day window — so it must not fall through to the conservative 35-day
  generic fallback. Every other class is unchanged: `weekly` 15 d, `monthly`
  35 d, unknown labels 35 d.
- Prepaid API wallets are a separate snapshot list (`wallets`), not providers:
  no percentages, reset windows or period, and they never enter quota history,
  prediction or notifications. OpenRouter reads the official credits endpoint
  with the OpenCode auth entry; the key never leaves the process.
- API Wallets Phase C (candidate): DeepSeek's prepaid balance joins OpenRouter
  in the same wallet list, read from the official balance endpoint
  (`GET https://api.deepseek.com/user/balance`). The credential is resolved
  read-only from the OpenCodex provider config, falling back to the OpenCode
  auth file; no credential record is created or modified. Money is carried per
  currency (USD, CNY): amounts are never summed, converted, or read as USD
  when they are not, and the floating bar keeps exactly one shared 44 px
  wallet slot whose card lists every wallet with its own currency.
- The compact wallet slot adds 44 px beside the unchanged provider meters
  (revealed bar 646 px). The floating window's declared native maximum is
  646 px, matching that widest layout; a regression test pins the two
  together.
- The resting dock has no width of its own: it takes the active bar's width
  for the same visible providers and the same wallet slot, so resting,
  revealed and pinned share one footprint and the resting meters sit exactly
  on the revealed bar's meters. The dock shows meters only, plus one wallet
  status DOT in the revealed bar's own wallet slot — a wallet is an absolute
  money balance, so it never gets a meter, a fill, or a percentage.
- The floating bar's Grok detail card shows the runtime's passive Grok Bot
  observation — the same one the main dashboard renders — so both surfaces
  describe one pool from one source. The manual accessibility read stays the
  explicit fallback and never displaces a live passive reading.
- The OpenAI/Codex account id IS the provider id: the primary account keeps
  the historical `openai-codex` id, the second account uses the
  account-scoped `openai-codex:secondary`. Every provider-keyed subsystem
  (last-good, history, cooldowns, notification state) therefore isolates
  the two accounts for free, and one account's failure, expiry or cooldown
  can never invalidate the other account's data. Account aliases are display
  only and never appear beside the compact bar's percentages.
- Each Codex account reads its own Codex home, which holds the account's own
  `auth.json`. The app only reads that file: it never performs a login, never
  writes, copies or shares a credential, and never scrapes a browser
  session. The account owner performs the login themselves.
- The floating bar's "!" badge marks a degraded READING and is therefore
  drawn only over a value. A provider with no reading at all — still
  loading, or whose local source is unavailable — shows a bare em dash, and
  the expanded card states the reason.

## Evidence and limits

- Verified on 2026-10-17 at the accepted candidate SHA: frontend 1116 PASS;
  Rust 843 PASS / 15 intentionally ignored live probes;
  `cargo check --locked --all-targets` PASS. Release integrity verification on
  2026-10-18: 17 PASS / 0 FAIL.
- Focused provider/component tests cover window selection, reset text,
  missing/stale/error states, explicit refresh and provider compatibility.
- Wallet candidate verified on 2026-10-21 at `faa87c9378507f3daf72f6ac818a82bf94a5beab`
  (`0e829c0` plus the 646 px maximum-width correction): frontend 1157 PASS;
  Rust 875 PASS / 16 intentionally ignored live probes; `cargo check --locked
  --all-targets` PASS; `npm run build` PASS; `npm run scan:secrets` PASS.
  Native Tauri visuals and a live authenticated OpenRouter balance remain
  Human Acceptance checks.
- Release integrity verification on 2026-10-22 for v0.8.15: 18 PASS / 0 FAIL
  (1 skipped: local worktree cleanliness). The published installer and
  signature were re-downloaded after publication and re-hashed; both match
  the run manifest, and `minisign-verify 0.2.5` with `allow_legacy=false`
  passes against the published installer.
- Release integrity verification on 2026-10-22 for v0.8.16: 18 PASS / 0 FAIL
  (1 skipped: local worktree cleanliness). The published installer and
  signature were re-downloaded after publication and re-hashed; both match
  the run manifest, and `minisign-verify 0.2.5` with `allow_legacy=false`
  passes against the published installer.
- Maintenance candidate verified on 2026-10-22 at `bd34798`: Rust 970 PASS /
  0 FAIL / 18 intentionally ignored live probes;
  `cargo check --locked --all-targets` PASS (the same 3 pre-existing
  dead-code warnings in `zcode_reset` / `zcode_plans`);
  `npm run build` PASS; `npm run scan:secrets` PASS (4 files, `dist/` and
  `tauri.conf.json`). Both fixes are proven by a negative control: the new
  reset-plausibility tests and the new credential-redaction test each fail
  against the unfixed code. No frontend source changed, so no frontend
  behavior is affected.
- The MiniMax `AuthStore` `Debug` over the raw OAuth record is closed on the
  maintenance candidate branch: the derived `Debug` is replaced by a manual
  redacting impl, so no access token, refresh token, id token, client id,
  user id, email or account id can reach a log through formatting. The
  finding was latent (no call site formatted the store) and was tracked as
  Linear MIC-315; it was not fixed in v0.8.16 because the release commit is
  version-only and no release policy requires the remediation.
- Authenticated OpenDesign validation requires the user-owned Plan & balance
  page in Chrome. Agent validation is separate from Human Acceptance, which the
  operator recorded against the candidate SHA before the release.
- Native validation covered the registry, the seven-provider floating layout,
  authenticated quota values (5-hour 92% / 7-day 86%) and the stale/error path.
- Dated provider diagnostic: Codex, Antigravity, Grok and Qwen PASS;
  Z.ai FAIL (`unexpected_response`), OpenCode Go UNVERIFIED (`auth_invalid`),
  OpenDesign UNVERIFIED (manual authenticated page unavailable). These results
  require the existing operator release decision and are not waived.
- Release follows `docs/release-runbook-v0.8.0.md`, `docs/ui-direction.md` and
  the existing signed workflow and integrity verifier. Required gates remain.
- Execution/release status is tracked in Linear `MIC-311`; this file records
  technical state and does not replace that backlog.

## Phase D — MiniMax subscription quota (in progress)

- Branch `codex/minimax-quota-phase-d`, cut from the published v0.8.15
  baseline `9ac6fe7fb6fb7ccebd081d79106d8e175e9a2110` in the isolated
  a local worktree (path withheld).
- `minimax-token-plan` is a standard provider: official read-only endpoint
  `GET https://www.minimax.io/v1/token_plan/remains`, Bearer subscription key
  (`sk-cp-…`). The credential is resolved read-only from the MiniMax Code
  CLI's managed-login store through the account route; the CLI's OAuth
  refresh token is never used, because MiniMax rotates it on use and doing
  so would sign the user out of their own desktop app.
- Two windows: `5-hour` and `Weekly`. MiniMax reports REMAINING percent, so
  the adapter converts to used percent explicitly; `end_time` /
  `weekly_end_time` are absolute epoch milliseconds, while `remains_time` /
  `weekly_remains_time` are relative seconds and are ignored. The shared
  `general` pool is reported alone, so model-specific and media pools are
  never double-counted.
- Verified on 2026-10-22 against the user's own one-month plan: live quota
  read succeeded (both windows, correct resets); Rust 921 PASS / 16 ignored
  live probes; frontend 1160 PASS; `cargo check --locked --all-targets` PASS;
  `npm run build` PASS; `npm run scan:secrets` PASS. See
  `docs/minimax-provider.md`.
- Merged and published as part of v0.8.16; see the release record below.

## Combined v0.8.16 integration (released)

- Branch `codex/v0.8.16-combined-integration`, worktree
  a local worktree (path withheld), cut from the published v0.8.15
  baseline `9ac6fe7fb6fb7ccebd081d79106d8e175e9a2110` (= `origin/main`).
  All four phases share that baseline as their merge base.
- Four `--no-ff` merges preserve each phase's provenance as a second parent:
  Phase A `a3bb6a6` (`codex/floating-dock-phase-a`), Phase B `50ac9bf`
  (`codex/monitor-recovery`), Phase C `0d01380`
  (`codex/deepseek-api-wallet`), Phase D `919f41e`
  (`codex/minimax-quota-phase-d`). All four commits are ancestors of the
  integration head.
- Three real conflicts, all resolved by preserving both phases' behavior:
  `src/lib/floatingQuota.ts` (import union — Phase A's `GrokBotUsage` /
  `grokBotFor` with Phase C's wallet model),
  `src/components/FloatingQuotaWindow.test.tsx` (Phase A's dock-dot
  assertions rewritten onto Phase C's shared-wallet vocabulary), and
  `src-tauri/src/runtime.rs` (import union — Phase C's `WalletAmount` with
  Phase D's `minimax_token_plan`).
- One integration defect fixed beyond the textual conflicts: the resting
  dock's wallet dot read `wallets[0]`, which is Phase A's single-wallet
  model. Phase C replaced it with ONE shared wallet slot covering every
  wallet, so the dot now uses `floatingWalletSlotState` /
  `floatingWalletSlotLabel` — the same aggregate state and spoken label the
  revealed slot uses. The two placements can no longer disagree.
- Verified on 2026-10-22 at `030dde91e10b7a22c9f57e92240520bd70297804`:
  frontend 1257 PASS (71 files); Rust 966 PASS / 18 intentionally ignored
  live probes; `cargo check --locked --all-targets` PASS (3 pre-existing
  dead-code warnings in `zcode_reset` / `zcode_plans`, untouched by every
  phase); `npm run build` PASS; `npm run scan:secrets` PASS;
  `npm run tauri build` PASS; release integrity verifier 7 PASS / 0 FAIL /
  1 skipped.
- Human Acceptance of the combined surfaces was recorded by the operator
  (APPROVED); an independent fresh-context review of the exact candidate
  returned PASS with no P0/P1 findings. The candidate was merged into `main`
  as PR #19 and published as v0.8.16 — see
  `docs/release-verification-v0.8.16.md`.
