## BOOTSTRAP
Validate an opt-in manual Claude quota observation with separate native attribution on v0.8.43.
Two control-only reads succeeded on Claude Code 2.1.330. The second has an incomplete five-hour window.
The local v0.8.44 candidate keeps passive history, notifications and paid Ping separate. No application installation.
NEXT ACTION: Verify the exact candidate through independent native Antigravity Neon review and the applicable release gates.

## STATUS
PARTIAL. Local v0.8.44 candidate. Public stable remains v0.8.43.

## RESULT / VERDICT
ROLE: worker. TASK: recover the stalled native Claude read and prepare the manual-only v0.8.44 candidate.
The operator authorized native-source observations independently of statusLine account binding.
A missing reset invalidates only its own window. The second response supports the weekly value alone.

## EXECUTION METADATA
Candidate implementation: main/gpt-6.2-sol, medium; Codex in T3 Code;
SESSION TYPE: implementation. SUBAGENTS USED: 0 for implementation.
Historical discovery: p696c58/gpt-6.2-astra; effort and duration UNAVAILABLE.

## TARGET / CANDIDATE
LimitScope branch `feature/claude-native-usage-0844` on 2026-11-30.
Origin main `81f9ae54ee0ecd7f366a25971c8c935bcbcdda96`; recovery began at
`0fa3e7a92735ad5d4200669cca275b4f8b0549ab` with the partial
`src-tauri/src/claude_native.rs` untracked. The parent run 5 and both writers
were interrupted at 09:56:01 UTC. Their writes were preserved. This handoff
is included in the candidate commit.

## EVIDENCE
Both reads used the installed signed executable, native firstParty Claude Pro auth, fresh scratch cwd, one UUID-matched get_usage control request and no user input. Each emitted system and control_response, exited 0, with empty stderr and scratch cwd at exit.
- 01:59:51 UTC, 5.45 s. Five-hour 19%, reset 05:40 UTC. Weekly 28%, reset December 1 18:00 UTC. An unstructured substring match did not establish HTTP 429.
- 06:58:41 UTC, 3.19 s. Matched success, no envelope error, rate_limits_available true. Five-hour utilization 0 with no reset value. Weekly 29%, reset December 1 18:00 UTC.
- Passive sample from November 29 02:09:29 UTC, 30% and 20%, without account binding. No contemporaneous official comparison.
- Protocol reference: https://github.com/d-mato/claude-usage-bar/blob/5328840a0edca760e49f8ad414226c79a2e6006e/claude-usage.5m.py#L79-L101
- The new main-window command accepts no arguments. The launched CLI receives
  one UUID-correlated control frame with transcript behavior scanning disabled.
  Windows starts the child suspended and assigns it to a kill-on-close job
  before resuming. The runner limits time, rejects stderr and bounds stdout.
  The CLI build is pinned to the locally verified signed artifact and upgrades
  require an explicit compatibility update.
- The parser rejects mismatched responses and non-subscription replies. The
  panel discards the prior result on a new read or close. The native values
  and timestamps do not feed the provider runtime.
- Frontend suite: 1,733 passed. Frontend production build and secret scan passed.
- Six targeted Rust checks passed, including the observed response shapes,
  single-flight behavior and offline Windows process boundaries.

## RISKS / BLOCKERS
The earlier probes yielded no observed model turn. Server measurement time,
provider account equality and internal Claude bookkeeping remain unverified.
The source S8 verifier flags the already shipped `claude_cli` registration
on base v0.8.43. Its rule remains unchanged. No CI or publication is recorded
for this candidate.

## NEXT ACTION

Verify the exact candidate through independent native Antigravity Neon review and the applicable release gates.
