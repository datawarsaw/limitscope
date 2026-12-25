# LimitScope v0.8.51 — Release Notes

Keep Claude Code's 5-hour and weekly limits up to date automatically, with clearer ages and a data-first dashboard card.

## Changes

- **Live Claude Code limits** keep Claude's 5-hour and weekly windows fresh while the Claude Code switch is on, merging Claude Code's local usage cache with the statusLine hook so unchanged values no longer age into "Last known" after 15 minutes.
- **Adaptive checks with backoff** run on a nominal 5-minute interval during recent activity, slow to 15 minutes in the first idle hour and 30 minutes after that (at most 10 minutes when a window is at or above 80% used), check once 60 seconds after a window reset or system resume, cap starts at 12 per rolling hour, and back off (10, 20, 40, 60 minutes) on failures or repeated unmoved server reads. Each check is scheduled 60 seconds past the nominal interval because the CLI's own cache lifetime is jittered above 5 minutes (measured live: true fetches at cache ages 301-333 s, replays up to 335 s), so checks land past the cache expiry and fetch fresh data instead of replaying it.
- **Floating bar and summary surfaces** now lead Claude Code with the 5-hour session window, mark the weekly allowance alongside it, and switch to the weekly window automatically if weekly usage reaches 80% and exceeds the 5-hour window.
- **Dashboard Claude card** leads with the headline, both windows, per-window observation ages (combined into one line when synced within a minute), and honest check notes ("Checking now…", "Checks are slowed down for now", or the next check time). Ping, statusLine setup, and the manual native read move into a collapsible **More Claude options** section while keeping errors and unfinished setup visible.

## Privacy

While the Claude Code tool switch is on and no Claude route override environment variable is set, LimitScope reads only the single `cachedUsageUtilization` key from `%USERPROFILE%\.claude.json` (typed to the 5-hour and 7-day percentages, reset timestamps, and `fetchedAtMs`; every other key is skipped and never stored or logged) alongside its own local statusLine store and receipt files. When a fresh server reading is due, LimitScope starts the installed, Authenticode-verified `claude.exe` on Windows to send one control-only `get_usage` frame with no prompt and no model turn, so automatic checks do not spend subscription quota. LimitScope never opens `.credentials.json`, tokens, or transcripts, and makes no direct HTTP request to Anthropic. A small versioned file `claude-live-schedule-v1.json` in the per-user app data directory remembers only scheduling metadata across restarts — the last attempt time, the start times of the last hour, the backoff level, the unmoved-read counter and the unavailable flag — so an app restart cannot bypass the rate policy; it contains no quota values, file paths or account data. The optional **Ping Claude** action remains manual-only and explicitly states that it sends one prompt.

## Compatibility

Turning Claude Code off in **Settings → Providers & Wallets → Tools** stops all metadata checks, file reads, and automatic CLI reads immediately without deleting saved history. When a Claude route override (`CLAUDE_CONFIG_DIR`, `ANTHROPIC_*`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH_*`, `CLAUDE_CODE_ENTRYPOINT`, or `CLAUDE_CODE_CUSTOM_OAUTH_URL`) is present, the live lane disables itself and falls back to passive statusLine display.

## Known limitations

- Automatic live checks require a verified local Windows Claude Code installation on a first-party claude.ai subscription; unsupported CLI versions or routes surface as unavailable and retry once an hour.
- The live check for this release exercised the real Claude Code engine and local `.claude.json` cache with 8 control-only `get_usage` reads at targeted cache ages: 2 caused true server fetches (at cache ages 301.0 s and 332.6 s) and 6 replayed the still-valid cache (up to 334.5 s) — the CLI's cache lifetime is jittered above the nominal 5 minutes, which is why scheduled checks carry a 60-second margin; no read errored and no usage percentage moved. The full multi-provider live diagnostic was not run for v0.8.51.
- Browser fixtures and automated tests do not verify all live provider responses, interactive sign-in, Windows notification delivery, or installer upgrades.
