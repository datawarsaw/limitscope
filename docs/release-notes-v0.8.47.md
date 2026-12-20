# LimitScope v0.8.47 — Release Notes

The manual native Claude quota read works again after Claude Code updates.

## Fixes

- **Read native quota** no longer requires one exact Claude Code build. Before,
  every Claude Code update disabled it. LimitScope now accepts Claude Code
  2.1.330 or newer when Windows trusts its signature, the publisher is
  Anthropic and the product is Claude Code.
- The program that LimitScope starts must be the same file it verified. Files on
  network or removable drives are refused.
- Error messages now distinguish an untrusted Claude Code program, unsupported
  routing and an unreadable response. Passive statusLine monitoring keeps
  working in each case.

The rules are in the
[executable trust contract](claude-native-cli-trust.md).

## Compatibility

The read is still manual, sends no prompt and stays separate from statusLine
data and history. Settings, history, storage formats and updater trust are
unchanged.

## Known limitations

- A future Claude Code version can change its response. LimitScope then shows
  an error instead of a quota value.
- A Claude Code build without an embedded Anthropic signature is refused.
- The check uses certificate data already on the PC, so a recent revocation
  may not be detected.
- The installer has no Authenticode signature, so Windows may warn when it is
  run by hand.
