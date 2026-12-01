## BOOTSTRAP
Validate an opt-in manual Claude quota observation with separate native attribution on v0.8.43.
Two control-only reads succeeded on Claude Code 2.1.330. The second has an incomplete five-hour window.
The local v0.8.44 candidate keeps passive history, notifications and paid Ping separate. No application installation.
NEXT ACTION: Verify the S8 graph correction and complete the applicable release gates for PR #58.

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
- Frontend suite: 1,734 passed. Frontend production build and secret scan passed.
- Full Rust suite after the correction: 1,276 passed, 21 ignored.
- The first native Neon review of `adf02dcc674b4b236cf29890d63a82c1ad9256a0`
  failed on the IPC matrix counts, S8, reset tolerance, route checks and
  scratch teardown. The correction updates the counts, accepts bounded
  clock skew, limits user settings sources and waits briefly for process exit.
- An exact-launch probe first failed before spawn because the signed
  387,754,656-byte binary exceeded the candidate cap. After pinning the
  verified size, CLI help succeeded offline through the confined runner.
  Two subsequent control-only executions confirmed the transport path, and
  the second classified its frames without retaining raw output. The signed
  CLI emitted a system frame with a session ID and no turn-init route fields,
  followed by a matched Pro response, empty model usage and two reset
  timestamps. The strict init assumption rejected those live replies.
  The correction replays the observed shape in deterministic tests.

## RISKS / BLOCKERS
The earlier probes yielded no observed model turn. Server measurement time,
provider account equality and internal Claude bookkeeping remain unverified.
The original S8 verifier flagged the already shipped `claude_cli`
registration on base v0.8.43. The correction allows only the two reviewed
CLI commands and audits their sources. Other Claude adapters remain forbidden.
No CI or publication is recorded for this candidate.

## NEXT ACTION

Verify the S8 graph correction and complete the applicable release gates for PR #58.

## Release acceptance and S8 follow-up

The operator recorded release-specific acceptance on 2026-12-01 for the
seven nonpassing REQUIRED provider results reproduced on both v0.8.43
(2026-11-30T10:55:49.420Z) and candidate v0.8.44
(2026-11-30T10:25:54.906Z). Results and dates remain intact, including
Mistral's baseline network failure and candidate PASS. No inactive scope
was declared. The decision covers those existing results and keeps the
release's security and regression gates in force.
[Decision and dated results](https://app.notion.com/p/4187a62a203c816d95c9e9d8fb018f0f)

The S8 follow-up for PR #58 fingerprints the reviewed reachable Rust
sources and requires direct root bindings. A changed import, nested module
or path replacement fails until reviewed. Regression fixtures cover new
nested dependencies, path indirection and delegation through shared Rust
code. The diagnostic policy improvement remains separate backlog.
