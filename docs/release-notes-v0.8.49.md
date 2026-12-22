# LimitScope v0.8.49 — Release Notes

Adds minimal passive binary balance status for Perplexity inside the expanded
API Wallets card without changing the floating bar / notch.

## Changes

- **Perplexity binary balance status**: inside the expanded **API Wallets**
  card, Perplexity displays either green **Positive balance** or red
  **Payment required** alongside its observation timestamp and masked
  credential tail — with no extra status dot, no HTTP badges, no manual
  Refresh button, and no changes to the floating bar / notch.
- **Zero-spend passive observation**: LimitScope never polls Perplexity or
  consumes inference credits. Instead, it reads a local secret-free status
  file (`%APPDATA%\com.ratelimits.desktop\perplexity-status-v1.json`) written
  by the bundled stdio MCP observer (`scripts/perplexity-mcp-observer.mjs`),
  bound to the current Perplexity key via SHA-256 fingerprint (fail-closed on
  key rotation).
- **Settings toggles**: Perplexity is now monitored and visible in the
  floating API Wallets card by default (`Settings → Providers & Wallets → API
  Wallets`), and stays hidden in the card until a real observation is
  recorded.

## Compatibility

Existing OpenRouter and DeepSeek live wallet balances, floating bar notch
behavior, provider quotas, history, storage formats, and updater trust are
unchanged.

## Known limitations

- Because the public Perplexity API does not expose a numeric credit balance
  endpoint, only binary status (`Positive balance` / `Payment required`) is
  reported, updated passively from observed MCP calls.
- The installer has no Authenticode signature, so Windows may warn when it is
  run by hand.
