## BOOTSTRAP
Validate an opt-in manual Claude quota observation with separate native attribution on v0.8.43.
Two control-only reads succeeded on Claude Code 2.1.330. The second has an incomplete five-hour window.
Keep passive history, notifications and paid Ping separate. No application installation.
NEXT ACTION: Implement strict native response parsing against both observed response shapes.

## STATUS
PARTIAL. No release candidate.

## RESULT / VERDICT
ROLE: discovery. TASK: classify the control responses before implementing separate manual refresh.
The operator authorized native-source observations independently of statusLine account binding.
A matched success and a missing reset can coexist. Reject the partial observation as a whole.

## EXECUTION METADATA
MODEL: p696c58/gpt-6.2-astra. HARNESS: Codex in T3 Code. SESSION TYPE: discovery.
Current effort, service tier and active duration: UNAVAILABLE. SUBAGENTS USED: 0.

## TARGET / CANDIDATE
LimitScope branch feature/claude-native-usage-0844 and origin/main at 81f9ae54ee0ecd7f366a25971c8c935bcbcdda96 on 2026-11-30. Clean before adding this handoff.

## EVIDENCE
Both reads used the installed signed executable, native firstParty Claude Pro auth, fresh scratch cwd, one UUID-matched get_usage control request and no user input. Each emitted system and control_response, exited 0, with empty stderr and scratch cwd at exit.
- 01:59:51 UTC, 5.45 s. Five-hour 19%, reset 05:40 UTC. Weekly 28%, reset December 1 18:00 UTC. An unstructured substring match did not establish HTTP 429.
- 06:58:41 UTC, 3.19 s. Matched success, no envelope error, rate_limits_available true. Five-hour utilization 0 with no reset value. Weekly 29%, reset December 1 18:00 UTC.
- Passive sample from November 29 02:09:29 UTC, 30% and 20%, without account binding. No contemporaneous official comparison.
- Protocol reference: https://github.com/d-mato/claude-usage-bar/blob/5328840a0edca760e49f8ad414226c79a2e6006e/claude-usage.5m.py#L79-L101

## RISKS / BLOCKERS
Response receipt does not establish upstream fetch time. No observed model turn. Native internal bookkeeping unmeasured. No implementation, CI, independent review, release, or updater verification.
