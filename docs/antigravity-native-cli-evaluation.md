# Antigravity native CLI evaluation

**Decision (2026-11-29): retain the Cloud Code Assist live-first and OpenCode-cache fallback adapter.** The Windows sandbox evaluated `agy.exe` 1.5.16 with auto-update disabled and built-in slash commands explicitly enabled. It did not establish the conditions for automatic CLI usage reads.

- The sandbox worker reported that the three paired reads matched the active quota windows within rounding and had matching resets. The CLI supplied no account or project identifier and used a separate credential store. The readings cannot establish account equivalence. Unused third-party windows also used an epoch-zero reset sentinel in the CLI response.
- The worker reported zero model turns and tokens for the configured slash-command reads. Its unauthenticated Windows probe entered an interactive OAuth path and required termination. The macOS browser-suppression approach in [the MIT-licensed reference](https://github.com/KevinLogan84/grok-cursor-usage/tree/v2.0) provides no verified Windows guarantee.
- The worker measured roughly 2.8–4.1 seconds for CLI reads and 0.64–0.72 seconds for baseline reads. It reported changes to 201–202 files per CLI read, including MCP schema caches and local logs. These samples establish no practical advantage.
- The integration review checked the scope of the offline experiment and retained this decision record. Live probes were not repeated. The sandbox commit was `3811bf2f6513623c3c63bb1b99809032bb6e9f45`.

A future evaluation needs verified identity, a non-interactive Windows failure mode, and a bounded quota-only read with a practical advantage. Numeric matches alone cannot justify routing across credential stores.
