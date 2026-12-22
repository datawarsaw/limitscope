# LimitScope v0.8.48 — Release Notes

Registers Perplexity in the API Wallets settings section alongside OpenAI.

## Changes

- **Perplexity API Wallet placeholder**: Perplexity is now registered in
  `Settings → Providers & Wallets → API Wallets` with both **Monitor** and
  **Floating bar** switches disabled by default, accompanied by an explanation
  that the public Perplexity API does not expose a prepaid remaining balance
  endpoint.
- The runtime entry (`perplexity`) is offline and fails closed without sending
  network requests, reading credentials, scraping web consoles, or fabricating
  an estimated balance.

## Compatibility

Existing OpenRouter and DeepSeek live wallet monitoring, provider quotas,
history, storage formats, and updater trust are unchanged.

## Known limitations

- Live Perplexity balance monitoring remains unavailable until Perplexity
  publishes a documented prepaid remaining balance API endpoint.
- The installer has no Authenticode signature, so Windows may warn when it is
  run by hand.
