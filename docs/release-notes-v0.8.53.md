# LimitScope v0.8.53 — Release Notes

One account on the floating bar can now carry a small violet flame next to its percentage, telling you which subscription to use up first because quota is left and its weekly reset is near.

## Changes

- **Use-first flame**: at most one account on the floating bar shows a 12px violet flame (#A78BFA) beside its percentage. The flame marks the subscription with the earliest weekly reset among pools that still have plenty of quota left. Nothing else on the bar, card, or dashboard moves or changes.
- **The rule**: only Codex (main and secondary), Claude Code, and Antigravity are considered. A pool qualifies when its weekly reset is within 72 hours and at least 15% is usable. The main Codex account keeps a 5% reserve in both windows; all other accounts may go to 0. Once a pool qualifies it stays eligible for that same weekly window until usable drops below 1%, so the last 15% is burnt too. An exhausted 5-hour window only pauses a pool — it becomes available again when the 5-hour reset passes. Stale, error, paused, or unavailable accounts are excluded. When two resets are within 10 minutes of each other, the larger usable wins, then a fixed account order.
- **Detail card**: the winner's card shows one extra line at the bottom — flame + "Use first." + "Resets soonest with plenty left." When usable drops under 15% it reads "Finish the last N% before it resets." For Antigravity the pool is named: "Use first with Gemini models." or "Use first with Claude models."
- **Accessible name**: the winner's segment gains ", use first" in its spoken label. No live announcement when the flame moves.

## Compatibility

No settings, stored data, or updater behaviour change. Updating from v0.8.52 keeps every preference and history entry. The only persisted state is a small sticky-eligibility memory (pool key + weekly reset time) in localStorage, which is safely ignored when unavailable.
