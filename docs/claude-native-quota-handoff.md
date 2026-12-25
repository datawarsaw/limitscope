## BOOTSTRAP
Validate an opt-in manual Claude quota observation with separate native attribution on v0.8.43.
Control-only reads succeeded on Claude Code 2.1.330 (v0.8.44 work) and, with the v0.8.47 trust change, on 2.1.351.
Passive history, notifications and paid Ping stay separate. No application installation.
NEXT ACTION: Complete the remote release gates for v0.8.47. See "v0.8.47 candidate" below.

## STATUS
v0.8.44 is released with the exact 2.1.330 pin. The v0.8.47 candidate replaces
that pin and is not published. The sections before "v0.8.47 candidate" record
the v0.8.44 work.

## LIVE LANE UPDATE (2026-12-25, owner-approved)
The native control-only read is no longer manual-only. The Claude live lane
(runtime.rs + claude_live_runtime.rs) starts the same reviewed control-only
`get_usage` read on a schedule when the Claude Code tool switch is ON and no
route override is present: 5 min when active, 15 min for the first idle hour,
30 min after; never slower than 10 min at >=80% used; 5 min floor; cap 12
starts per rolling hour; one read at a time sharing the attempt lock with the
manual button; never on the async runtime's worker threads. After each read
the lane re-reads the ONE approved `.claude.json` key (`cachedUsageUtilization`);
`fetchedAtMs` moved means a true fetch (its time becomes the observation
time), unmoved means a replay. Backoff 10/20/40/60 min on failure or two
unmoved reads on a stale cache. The S8 rule is now "manual commands plus the
one reviewed scheduler entry"; the verifier audits that only runtime.rs calls
into `claude_cli::refresh_native_blocking`.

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
  The v0.8.44 CLI build was pinned by size and SHA-256. That pin rejected
  every upgrade and is replaced by the
  [executable trust contract](claude-native-cli-trust.md).
- The parser rejects mismatched responses and non-subscription replies. The
  panel discards the prior result on a new read or close. Since the live-lane
  update (2026-12-25), the native read feeds the provider runtime through the
  `.claude.json` cache key: the lane re-reads `cachedUsageUtilization` after
  each read and merges it with the statusLine store per window. The raw
  native response itself is still not retained.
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

Complete the remote release gates for v0.8.47.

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
code. Since the live-lane update the rule is "manual commands plus the one
reviewed scheduler entry": the verifier also audits that only
`src-tauri/src/runtime.rs` calls into `claude_cli::refresh_native_blocking`
from any src-tauri/src file, and still fails for direct Anthropic HTTP usage
calls, credential file reads and unknown Claude modules. The diagnostic
policy improvement remains separate backlog.

## v0.8.47 candidate

On 2026-12-20, after replacing the exact 2.1.330 binary pin with local-volume,
stable file-ID, Authenticode/EV publisher and handle-bound PE version-resource
verification (`src-tauri/src/claude_native_windows.rs`), independent re-review
verified the corrective delta (placeholder file-ID rejection, fixed local
volume enforcement, bounded handle-only PE resource parsing, and no new
production module edge; `regression_tests` in `claude_native.rs` is strictly
`#[cfg(test)]`). `CLAUDE_S8_GRAPH` in `scripts/verify-release-integrity.mjs`
was refreshed to the reviewed LF SHA-256 digests (`claude_native`:
`121f041a1395f0c62492abf5e450ae0d884988f425bc64543d3dcea989d7581f`;
`claude_native_windows`:
`fd2f3bf3418bd6faec7621241c31d72bd53900a7af17e2f7d7fd9080b5a1b6f5`).
Verification: `npm test` 114 files / 1,834 passed (including S8 unit tests);
candidate-mode `verify-release-integrity.mjs --version 0.8.47 --source-only`
(without bypass) passed S2/S5/S6/S7/S8 (failing only expected uncommitted S1
and unbumped S3) before the version bump.

Live verification, 2026-12-20 12:23 UTC: PASS on Claude Code 2.1.351.0.

- The operator authorized one manual read. A temporary harness compiled
  `claude_cli.rs` and both native sources in place, with the two digests above,
  and called `refresh_claude_native_quota` once. There was no retry.
- The installed executable passed the trust check. The strict parser accepted
  the response, and both windows had a value and a future reset. The read took
  3.2 seconds. Quota values are not recorded here.
- The request was one control frame without a prompt. No passive data or mock
  was used, and the per-read scratch folder was removed.
- The harness differed from the app in two ways. It redirected the scratch root
  to a temporary folder, and it started without the `CLAUDE*` variables of the
  agent session that ran it. The route override check stayed active.
- Not covered: the packaged app, its window and the quota panel, and a
  comparison with the usage shown by Claude itself.

The operator authorized publishing v0.8.47 if the live verification and the
release checks pass. Human Acceptance of the packaged app is not recorded. The
live provider diagnostic was not run for this version, so every provider row is
UNVERIFIED.
