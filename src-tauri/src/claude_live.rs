//! Pure merge of the two Claude Code quota sources, per window.
//!
//! Two independent sources describe the same subscription windows:
//!
//! * the **statusLine** store (`claude_statusline.rs`): written passively
//!   whenever Claude Code runs the user's statusLine hook. Its
//!   `observed_at` is when LimitScope received the hook document; a replay
//!   of an unchanged value does not advance it (the store's own rule).
//! * the **server** cache (`claude_usage_cache.rs`): the
//!   `cachedUsageUtilization` key of `.claude.json`, refreshed by any
//!   running Claude Code process every few minutes. Its true observation
//!   time is `fetchedAtMs` — when the server actually fetched the value,
//!   not when LimitScope read the file.
//!
//! This module merges them per window (5-hour and 7-day independently) into
//! one reading per window. It is pure: every input is a parameter, every
//! rule is a function, and the whole contract is unit-tested with a fake
//! clock. No file, network, clock or environment is read here.
//!
//! The rules, in priority order per window:
//!
//! 1. **Not started** (server only): the server reports 0% with no reset
//!    stamp. This is a real state — the window has not opened yet. It is
//!    shown as 0% without a reset, never fires alerts and never counts as
//!    a reset. When the server fetch carrying it is NEWER than the
//!    statusLine reading, it wins over that reading; an older not-started
//!    yields to a newer statusLine window.
//! 2. **Expired loses**: a window whose reset is past carries no current
//!    information and is dropped.
//! 3. **Same reset** (within `SAME_WINDOW_TOLERANCE_S`): the reading with
//!    the later true observation time wins. Only the SERVER may lower the
//!    shown value — a statusLine value lower than the shown one never wins,
//!    even with a later time, because a lagging session replays old values.
//!    A server value less than one point below the shown one does not move
//!    it down (rounding), and the rounding baseline applies only when the
//!    previous reading is the SAME window (reset within tolerance). The
//!    reset identity stays stable so threshold alerts do not re-arm from
//!    jitter. A statusLine replay (same value, same reset) keeps its
//!    no-advance rule: its observation time does not move. An unchanged
//!    value confirmed by a newer server fetch IS a fresh observation and
//!    advances its time.
//! 4. **Different resets, both open**: the server reading wins when its
//!    true observation time is newer; the statusLine value is not blended
//!    in. When the statusLine reading is newer it wins instead.

use crate::claude_statusline::WindowReading;
use crate::claude_usage_cache::CacheWindow;

/// Two reset stamps this close describe the same window (server-side
/// rounding between responses). Same value as
/// `claude_statusline::SAME_WINDOW_TOLERANCE_S`.
pub(crate) const SAME_WINDOW_TOLERANCE_S: i64 = 300;

/// A server value less than this far below the shown one does not move it
/// down: sub-point differences are rounding, not real usage movement.
pub(crate) const ROUNDING_TOLERANCE_POINTS: f64 = 1.0;

/// Which source a merged reading came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MergeSource {
    Server,
    Statusline,
}

/// One merged window reading — the single truth the runtime publishes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MergedWindow {
    pub used_percent: f64,
    /// Unix epoch seconds; `None` for the not-started zero window.
    pub resets_at: Option<i64>,
    /// True observation time (Unix epoch seconds): the server's
    /// `fetchedAtMs` for server readings, the hook receipt time for
    /// statusLine readings.
    pub observed_at: i64,
    pub source: MergeSource,
}

/// The outcome of merging one window.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum MergeOutcome {
    /// A reading is shown.
    Reading(MergedWindow),
    /// No current reading for this window (both sources absent or expired).
    None,
}

/// Merges one window from the two sources.
///
/// * `statusline` — the stored statusLine window, if any. Its
///   `observed_at` already encodes the no-advance-on-replay rule.
/// * `server` — the cache window, if any. `server_observed_at` is the true
///   fetch time (`fetchedAtMs / 1000`) of the cache key that carried it.
/// * `previous` — the merged reading shown last time, if any. It provides
///   the stable reset identity and the rounding baseline.
/// * `now_s` — the current time (fake clock in tests).
pub(crate) fn merge_window(
    statusline: Option<WindowReading>,
    server: Option<CacheWindow>,
    server_observed_at: i64,
    previous: Option<MergedWindow>,
    now_s: i64,
) -> MergeOutcome {
    // Drop expired readings first: a window past its reset carries no
    // current information from either source.
    let statusline = statusline.filter(|w| w.resets_at > now_s);
    let server = server.filter(|w| w.resets_at.is_none_or(|r| r > now_s));

    // Rule 1: server not-started state (0% with no reset stamp). Only the
    // server can report this; the statusLine store never stores a
    // reset-less window. It is shown as 0% without a reset and never counts
    // as a reset or an alert. A not-started from a server fetch NEWER than
    // the statusLine reading wins over it; an older not-started yields to
    // a newer statusLine window.
    if let Some(server_window) = server {
        if server_window.resets_at.is_none() && server_window.used_percent == 0.0 {
            if let Some(sl) = statusline {
                if sl.observed_at >= server_observed_at {
                    // The statusLine reading is at least as new: it wins.
                    return MergeOutcome::Reading(MergedWindow {
                        used_percent: sl.used_percent,
                        resets_at: Some(sl.resets_at),
                        observed_at: sl.observed_at,
                        source: MergeSource::Statusline,
                    });
                }
            }
            // The server fetch is newer (or there is no statusLine reading):
            // the not-started state wins.
            return MergeOutcome::Reading(MergedWindow {
                used_percent: 0.0,
                resets_at: None,
                observed_at: server_observed_at,
                source: MergeSource::Server,
            });
        }
    }

    match (statusline, server) {
        (None, None) => MergeOutcome::None,
        (Some(sl), None) => MergeOutcome::Reading(MergedWindow {
            used_percent: sl.used_percent,
            resets_at: Some(sl.resets_at),
            observed_at: sl.observed_at,
            source: MergeSource::Statusline,
        }),
        (None, Some(sv)) => MergeOutcome::Reading(MergedWindow {
            used_percent: sv.used_percent,
            resets_at: sv.resets_at,
            observed_at: server_observed_at,
            source: MergeSource::Server,
        }),
        (Some(sl), Some(sv)) => {
            let server_resets = sv.resets_at.unwrap_or(sl.resets_at);
            let same_window =
                (sl.resets_at - server_resets).abs() <= SAME_WINDOW_TOLERANCE_S;
            if same_window {
                merge_same_window(sl, sv, server_observed_at, previous, now_s)
            } else {
                merge_different_windows(sl, sv, server_observed_at, now_s)
            }
        }
    }
}

/// Both sources describe the same window (resets within tolerance). The
/// reading with the later true observation time wins; the reset identity
/// stays stable. Only the server may lower the shown value.
fn merge_same_window(
    sl: WindowReading,
    sv: CacheWindow,
    server_observed_at: i64,
    previous: Option<MergedWindow>,
    now_s: i64,
) -> MergeOutcome {
    let _ = now_s;
    let server_resets = sv.resets_at.unwrap_or(sl.resets_at);
    // Stable reset identity: keep the previously shown reset when it is
    // within tolerance, so alerts do not re-arm from jitter.
    let canonical_resets = previous
        .and_then(|p| p.resets_at)
        .filter(|r| (r - server_resets).abs() <= SAME_WINDOW_TOLERANCE_S)
        .unwrap_or(server_resets);
    // The rounding baseline applies ONLY when the previous reading is the
    // same window (reset within tolerance). A previous reading from a
    // different window must not anchor the rounding comparison.
    let rounding_baseline = previous
        .filter(|p| {
            p.resets_at
                .is_some_and(|r| (r - server_resets).abs() <= SAME_WINDOW_TOLERANCE_S)
        })
        .map(|p| p.used_percent);

    if server_observed_at > sl.observed_at {
        // The server fetched more recently than the hook delivered. Its
        // value wins — including a genuinely lower one, since usage can be
        // corrected down — unless the drop from the shown value is within
        // rounding tolerance.
        if let Some(shown) = rounding_baseline {
            if sv.used_percent < shown
                && (shown - sv.used_percent) < ROUNDING_TOLERANCE_POINTS
            {
                // Sub-point drop: keep the shown value but advance the
                // observation time — the newer fetch confirmed it. This is
                // what fixes the 15-minute "Last known" ageing for an
                // unchanged value.
                return MergeOutcome::Reading(MergedWindow {
                    used_percent: shown,
                    resets_at: Some(canonical_resets),
                    observed_at: server_observed_at,
                    source: MergeSource::Server,
                });
            }
        }
        MergeOutcome::Reading(MergedWindow {
            used_percent: sv.used_percent,
            resets_at: Some(canonical_resets),
            observed_at: server_observed_at,
            source: MergeSource::Server,
        })
    } else {
        // The statusLine reading is at least as new. Its own no-advance
        // rule is already encoded in `sl.observed_at`: a replay keeps the
        // old time. A statusLine value LOWER than the server's value or the
        // shown value in the same window NEVER wins — a lagging session
        // replays old values, including right after startup when `previous`
        // is `None`. Only the server may lower the shown value.
        let prev_same = previous.filter(|p| {
            p.resets_at
                .is_some_and(|r| (r - server_resets).abs() <= SAME_WINDOW_TOLERANCE_S && r > now_s)
        });
        let floor_from_server = (sv.used_percent, server_observed_at, MergeSource::Server);
        let highest_floor = match prev_same {
            Some(p) if p.used_percent > floor_from_server.0 => {
                (p.used_percent, p.observed_at, p.source)
            }
            Some(p) if (p.used_percent - floor_from_server.0).abs() <= f64::EPSILON => {
                if floor_from_server.1 > p.observed_at {
                    floor_from_server
                } else {
                    (p.used_percent, p.observed_at, p.source)
                }
            }
            _ => floor_from_server,
        };
        if sl.used_percent < highest_floor.0 {
            return MergeOutcome::Reading(MergedWindow {
                used_percent: highest_floor.0,
                resets_at: Some(canonical_resets),
                observed_at: highest_floor.1,
                source: highest_floor.2,
            });
        }
        MergeOutcome::Reading(MergedWindow {
            used_percent: sl.used_percent,
            resets_at: Some(canonical_resets),
            observed_at: sl.observed_at,
            source: MergeSource::Statusline,
        })
    }
}

/// The two sources describe different windows (resets beyond tolerance).
/// The expired one already lost; of two open windows the one with the
/// newer true observation time wins. Values are never blended.
fn merge_different_windows(
    sl: WindowReading,
    sv: CacheWindow,
    server_observed_at: i64,
    now_s: i64,
) -> MergeOutcome {
    let _ = now_s;
    let server_resets = sv.resets_at.unwrap_or(sl.resets_at);
    if server_observed_at > sl.observed_at {
        MergeOutcome::Reading(MergedWindow {
            used_percent: sv.used_percent,
            resets_at: Some(server_resets),
            observed_at: server_observed_at,
            source: MergeSource::Server,
        })
    } else {
        MergeOutcome::Reading(MergedWindow {
            used_percent: sl.used_percent,
            resets_at: Some(sl.resets_at),
            observed_at: sl.observed_at,
            source: MergeSource::Statusline,
        })
    }
}

/// Merges both windows and returns the pair. Independent per window: one
/// window's outcome never affects the other's.
pub(crate) struct MergedPair {
    pub five_hour: MergeOutcome,
    pub seven_day: MergeOutcome,
}

pub(crate) fn merge_pair(
    statusline_five: Option<WindowReading>,
    statusline_seven: Option<WindowReading>,
    server_five: Option<CacheWindow>,
    server_seven: Option<CacheWindow>,
    server_observed_at: i64,
    previous_five: Option<MergedWindow>,
    previous_seven: Option<MergedWindow>,
    now_s: i64,
) -> MergedPair {
    MergedPair {
        five_hour: merge_window(
            statusline_five,
            server_five,
            server_observed_at,
            previous_five,
            now_s,
        ),
        seven_day: merge_window(
            statusline_seven,
            server_seven,
            server_observed_at,
            previous_seven,
            now_s,
        ),
    }
}

#[cfg(test)]
#[path = "claude_live_tests.rs"]
mod tests;
