# LimitScope v0.8.55 — Release Notes

The "use first" flame now hops to the next account when the suggested one is exhausted, instead of disappearing.

## Changes

- **Use-first rule: the flame hops instead of disappearing.** The old rule required a pool's weekly reset to be within 72 hours and at least 15% usable; when the suggested account was used up and no other account met both conditions, the flame vanished entirely. The new rule considers any pool with at least 1% usable weekly quota whose reset is in the future (or unknown), so the flame moves to the next account until every account is exhausted. The 72-hour horizon, the 15% minimum, and the sticky-eligibility memory (localStorage) are removed; the computation is now a pure function of the current snapshot. Stale or cooling-down accounts are no longer excluded outright — they become a fallback tier, because an unused account goes stale precisely when it still has quota left.
- **Smarter tie-breaking.** When two pools' weekly resets are within 10 minutes of each other, a fixed account order decides — no usable comparison, so the order can never flap: secondary Codex first, then Claude Code, then Antigravity Gemini, then Antigravity Claude, with the main Codex account last (the owner keeps a reserve on it, so the subaccount must burn first; the two GPT accounts really reset about 8 minutes apart). Antigravity's Claude pool is demoted below other accounts when its Gemini Weekly pool is exhausted (the bar shows the Gemini number, so the flame would sit beside 0%), but still wins when it is the last pool with quota.
- **Retained data is a fallback, not excluded.** Accounts with health "error", health "cooldown", a usage error message, or a stale reading keep their retained last-good windows and fall to a fallback tier instead of being excluded outright — one failed refresh can no longer switch the flame off. Only monitoring-paused and health "unavailable" accounts are excluded entirely.
- **The detail-card note stays truthful.** "Resets soonest…" appears only when the winner genuinely has the earliest reset among all usable pools; "Finish the last N%…" appears only when little quota is left and a reset time exists; otherwise the note is just "Use first."

## Compatibility

No settings, stored data, or updater behaviour change. The old sticky-eligibility localStorage entry (`limitscope:use-first:sticky:v1`) is no longer read or written; it is harmless if present. Updating from v0.8.54 keeps every preference and history entry.
