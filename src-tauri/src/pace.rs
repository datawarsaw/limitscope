//! Fast-tick pace decisions (v0.8.57): while limits move, the shared runtime
//! tick runs faster than the user's resting Auto-refresh pace.
//!
//! The user's Auto-refresh setting is the resting pace. When it is
//! 5 minutes and limits are moving, the shared tick runs every
//! [`FAST_TICK_MINUTES`] minutes; settings 1, 15 and 30 are never changed.
//! "Moving" means the usedPercent of some monitored, enabled provider window
//! rose compared with the previous reading of the SAME account, window and
//! reset period (Claude lane commits included). Resets, drops, first
//! readings, retained/stale/error entries and wallets never count. The fast
//! pace holds until [`MOVEMENT_QUIET_MS`] pass without such a rise.
//!
//! Safety: when any provider answers with a rate limit (HTTP 429 or a server
//! `Retry-After` cooldown), no fast tick runs for [`RATE_LIMIT_BLOCK_MS`].
//! Existing Retry-After cooldowns, the Grok and wallet 15-minute cadences
//! are untouched.
//!
//! Every function here is pure over its inputs, so the whole policy is
//! unit-tested with a fake clock.

use std::collections::HashMap;

use crate::claude_statusline::SAME_WINDOW_TOLERANCE_S;
use crate::history::{parse_epoch_ms, QuotaObservation};

/// The fast shared-tick interval, in minutes.
pub(crate) const FAST_TICK_MINUTES: u64 = 2;
/// The only resting pace the fast tick ever replaces.
pub(crate) const FAST_TICK_RESTING_MINUTES: u64 = 5;
/// The fast pace holds until this long passes without a rising reading.
pub(crate) const MOVEMENT_QUIET_MS: i64 = 10 * 60 * 1000;
/// After a rate-limit answer, no fast tick runs for this long.
pub(crate) const RATE_LIMIT_BLOCK_MS: i64 = 30 * 60 * 1000;

/// The in-memory pace state. Both timestamps are epoch milliseconds;
/// in-memory only — a restart starts at the resting pace, which is the safe
/// direction.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct PaceState {
    /// The last instant some window's usedPercent rose against the previous
    /// reading of the same account, window and reset period.
    pub last_movement_at_ms: Option<i64>,
    /// The last instant any provider answered with a rate limit (429 or a
    /// server cooldown).
    pub last_rate_limit_at_ms: Option<i64>,
}

/// The effective shared-tick interval in minutes at `now_ms`. Pure.
///
/// Returns the resting pace unchanged for every setting other than
/// [`FAST_TICK_RESTING_MINUTES`], while a rate-limit block holds, and when
/// no movement is recent; otherwise [`FAST_TICK_MINUTES`].
pub(crate) fn effective_interval_minutes(
    state: &PaceState,
    resting_minutes: u64,
    now_ms: i64,
) -> u64 {
    if resting_minutes != FAST_TICK_RESTING_MINUTES {
        return resting_minutes;
    }
    if let Some(at) = state.last_rate_limit_at_ms {
        if now_ms - at < RATE_LIMIT_BLOCK_MS {
            return resting_minutes;
        }
    }
    if let Some(at) = state.last_movement_at_ms {
        if now_ms - at < MOVEMENT_QUIET_MS {
            return FAST_TICK_MINUTES;
        }
    }
    resting_minutes
}

/// True when the fast pace is active at `now_ms` (the effective interval is
/// shorter than the resting pace). Pure.
pub(crate) fn fast_pace_active(state: &PaceState, resting_minutes: u64, now_ms: i64) -> bool {
    effective_interval_minutes(state, resting_minutes, now_ms) < resting_minutes
}

/// The fast-tick deadline: [`FAST_TICK_MINUTES`] after the last cycle start,
/// never sooner. `last_cycle_started_at_ms` falls back to `now_ms` when no
/// cycle has run yet. Pure; the result may lie in the past, in which case the
/// tick is due now.
pub(crate) fn fast_tick_deadline_ms(last_cycle_started_at_ms: Option<i64>, now_ms: i64) -> i64 {
    last_cycle_started_at_ms.unwrap_or(now_ms) + FAST_TICK_MINUTES as i64 * 60_000
}

/// Records a rate-limit answer. Mutates the state.
pub(crate) fn note_rate_limit(state: &mut PaceState, now_ms: i64) {
    state.last_rate_limit_at_ms = Some(now_ms);
}

/// The logical window key for movement comparison: provider, account and
/// window label. The reset period is compared separately (see
/// [`detect_limit_movement`]).
type MovementKey = (String, Option<String>, String);

/// The newest stored observation per logical window. `stored` arrives in the
/// history store's canonical order (provider, account, window, time
/// ascending), so the last entry seen for a key is its newest observation.
fn newest_by_window(stored: &[QuotaObservation]) -> HashMap<MovementKey, &QuotaObservation> {
    let mut by_window: HashMap<MovementKey, &QuotaObservation> = HashMap::new();
    for observation in stored {
        by_window.insert(
            (
                observation.provider_id.clone(),
                observation.account.clone(),
                observation.window_label.clone(),
            ),
            observation,
        );
    }
    by_window
}

/// True when two `reset_at` stamps describe the SAME reset period, using the
/// project's shared same-window tolerance ([`SAME_WINDOW_TOLERANCE_S`], the
/// server-side rounding between responses — one shared rule, no variant
/// local to the pace): both missing, or both present, parseable and within
/// the tolerance. One missing, an unparseable stamp, or a stamp shifted
/// beyond the tolerance reads as a DIFFERENT period (a real reset or a
/// correction), so a rise across it never starts the fast tick. Pure.
fn same_reset_period(a: &Option<String>, b: &Option<String>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => match (parse_epoch_ms(x), parse_epoch_ms(y)) {
            (Some(x_ms), Some(y_ms)) => {
                (x_ms - y_ms).abs() <= SAME_WINDOW_TOLERANCE_S * 1000
            }
            _ => false,
        },
        _ => false,
    }
}

/// True when any accepted observation's usedPercent rose compared with the
/// newest stored reading of the SAME account, window and reset period.
///
/// Only rises count: resets (a `reset_at` shifted beyond the same-window
/// tolerance reads as a different reset period), drops, first readings (no
/// stored baseline) never count. The inputs are already gated — `stored` is
/// the history the runtime recorded and `accepted` is the post-confirmation
/// batch of genuine current observations — so retained, stale, error and
/// unknown entries and wallets never reach this function. Pure.
pub(crate) fn detect_limit_movement(
    stored: &[QuotaObservation],
    accepted: &[QuotaObservation],
) -> bool {
    let baselines = newest_by_window(stored);
    accepted.iter().any(|candidate| {
        let key: MovementKey = (
            candidate.provider_id.clone(),
            candidate.account.clone(),
            candidate.window_label.clone(),
        );
        match baselines.get(&key) {
            Some(baseline) => {
                same_reset_period(&baseline.reset_at, &candidate.reset_at)
                    && candidate.used_percent > baseline.used_percent
            }
            None => false,
        }
    })
}

#[cfg(test)]
#[path = "pace_tests.rs"]
mod tests;
