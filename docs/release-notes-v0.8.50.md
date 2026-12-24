# LimitScope v0.8.50 — Release Notes

Choose which tools LimitScope monitors and get fewer misleading quota alerts.

## Changes

- **Tool switches** in Settings → Providers & Wallets stop collection and remove
  a tool from both windows while keeping its history. Qwen Token Plan, MiniMax
  Token Plan and Z.ai start off. Reset preferences restores these defaults.
- **Tools** shows a short status for each active tool. Expand How to fix for
  setup help or use Re-login for an expired Codex account. Find inactive
  tools under Turned off. Paused Codex accounts remain visible.
- **Reset detection** keeps a moving reset estimate from splitting continuous
  usage into separate cycles in history and predictions.
- **Notifications** keep the opening reset time for each cycle and display the
  latest estimate. A moving estimate no longer suppresses future crossings
  or repeatedly triggers the same alert.
- **Idle windows** skip redundant React updates when a runtime check returns
  unchanged data.
- **MIC-310** resolves ties between fallback quota windows on the floating
  bar by preferring a window with a usable reset time.

## Compatibility

Existing Codex account controls and wallet preferences remain separate.
Visibility settings still allow monitoring to continue in the background.

## Known limitations

- Turning Claude Code off hides its controls. An explicit CLI action already requested can still run.
- A refresh finishing at the instant a tool is turned off may affect its cached reading or retry delay when it is turned back on.

Browser fixtures and automated tests do not verify live provider responses,
interactive sign-in, Windows notification delivery or installer upgrades.
