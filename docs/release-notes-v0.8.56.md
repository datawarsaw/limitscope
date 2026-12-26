# LimitScope v0.8.56 — Release Notes

Fixes a startup race that could surface "state not managed for field `handle` on command `set_refresh_interval`" in Settings.

## Changes

- **Startup race fixed.** On 0.8.55, Tauri built both config windows (with `create: true`, the default) before calling the app's `.setup()` hook. While the second window was created, WebView2 pumped messages, so the first webview could already invoke commands before `main.rs` had run `runtime::start` + `app.manage(runtime_handle)`. Every command reading `State<RuntimeHandle>` was exposed — not only `set_refresh_interval` — and the `FLOATING_VISIBLE_EVENT` listener had the same problem (registered after the windows existed). Now both windows carry `"create": false` in `tauri.conf.json`, and `main.rs` builds them inside `.setup()` only after the runtime handle, the tray item, the tray, and the floating-visible listener are all registered. No retries, no frontend message-hiding: the ordering is the fix.

## Compatibility

No settings, stored data, or updater behaviour change. No visual change. Updating from v0.8.55 keeps every preference and history entry.
