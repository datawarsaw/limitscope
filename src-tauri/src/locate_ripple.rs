//! The locate beacon's ripple overlay, owned by Rust.
//!
//! The waves must spread past the floating bar's own window bounds, so the
//! ripple is drawn in a temporary transparent overlay window: created for
//! one beacon, click-through, focusless, always on top, and destroyed when
//! the last crest fades. Since v0.8.58 the whole lifecycle lives here
//! instead of the webview: the floating window only asks for a beacon with
//! a validated physical-pixel rectangle, and the two narrow commands below
//! are the only way an overlay is ever created or destroyed. The webview no
//! longer holds `core:webview:allow-create-webview-window` or
//! `core:window:allow-destroy`.
//!
//! Why async commands: `WebviewWindowBuilder::build` deadlocks on Windows
//! when called from a synchronous command (tauri documents this as the
//! Webview2 issue, wry#583), because the calling thread is the main thread
//! and WebView2 creation needs its message pump. An async command runs on a
//! runtime worker thread, so the build and every setter dispatch to the
//! main thread while it stays free.
//!
//! The overlay page reuses the app's single HTML entry with a query param;
//! the surface dispatch (main.tsx) routes the window's label here. The page
//! itself performs no IPC at all.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Deserialize;
use tauri::window::Color;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

/// Label prefix of the overlay window; a generation suffix keeps repeated
/// locates from colliding with a window that is still being destroyed. The
/// frontend surface dispatch routes any label under this prefix to the wave
/// pool, so the prefix is part of the contract with main.tsx.
pub const LOCATE_RIPPLE_WINDOW_PREFIX: &str = "locate-ripple";

/// The overlay page: the shared entry, dispatched to the ripple surface.
/// Fixed here so a webview cannot point the overlay at any other URL.
pub const LOCATE_RIPPLE_URL: &str = "index.html?window=locate-ripple";

/// Bounds for the requested overlay rectangle, in physical px. The frontend
/// computes the stage from the bar's rect (bar width ×1.5 reach, clamped to
/// 320..1000 logical px, plus margins), so these bounds are generous
/// ceilings that only reject garbage, never a real multi-monitor layout.
const MIN_STAGE_PX: f64 = 1.0;
const MAX_STAGE_PX: f64 = 16_384.0;
const MAX_COORDINATE_PX: f64 = 1_000_000.0;

/// Bounds for the requested overlay lifetime. The frontend sends its wave
/// timing (three staggered crests plus a fade tail, ~2.2 s today); the
/// bounds only reject a wedged or hostile value.
const MIN_LIFETIME_MS: u64 = 500;
const MAX_LIFETIME_MS: u64 = 15_000;

/// How long a creation may take before the locate flow falls back to the
/// in-window pulse instead of waiting on a wedged WebView2 creation.
const CREATE_TIMEOUT: Duration = Duration::from_millis(1500);

/// The one live overlay label, if any. One beacon at a time: a newer locate
/// replaces the older ripple instead of stacking windows.
static CURRENT: Mutex<Option<String>> = Mutex::new(None);

/// Numbers the overlays, so a late timer can only ever destroy its own
/// generation's window.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// The beacon request from the floating window: the overlay rectangle in
/// physical px (already scaled by the frontend) and how long the waves may
/// live. Everything is validated before any window is created.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocateRippleInput {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    lifetime_ms: u64,
}

impl LocateRippleInput {
    fn validated(&self) -> Result<ValidatedRipple, String> {
        let finite = [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite());
        if !finite {
            return Err("locate ripple geometry must be finite".to_string());
        }
        if !(MIN_STAGE_PX..=MAX_STAGE_PX).contains(&self.width)
            || !(MIN_STAGE_PX..=MAX_STAGE_PX).contains(&self.height)
        {
            return Err("locate ripple stage size is out of bounds".to_string());
        }
        if self.x.abs() > MAX_COORDINATE_PX || self.y.abs() > MAX_COORDINATE_PX {
            return Err("locate ripple position is out of bounds".to_string());
        }
        if !(MIN_LIFETIME_MS..=MAX_LIFETIME_MS).contains(&self.lifetime_ms) {
            return Err("locate ripple lifetime is out of bounds".to_string());
        }
        Ok(ValidatedRipple {
            x: self.x.round() as i32,
            y: self.y.round() as i32,
            width: self.width.round() as u32,
            height: self.height.round() as u32,
            lifetime: Duration::from_millis(self.lifetime_ms),
        })
    }
}

struct ValidatedRipple {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    lifetime: Duration,
}

fn next_label() -> String {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    format!("{LOCATE_RIPPLE_WINDOW_PREFIX}-{generation}")
}

/// Destroys the window with `label` if it still exists. Best-effort and
/// idempotent: a window that is already gone is not an error.
fn destroy_label(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.destroy();
    }
}

/// Takes the current overlay label out of the slot and destroys it.
fn close_current(app: &AppHandle) {
    let label = CURRENT.lock().unwrap().take();
    if let Some(label) = label {
        destroy_label(app, &label);
    }
}

/// Builds, stages and shows one overlay. Runs on a runtime worker thread
/// (async command), so every dispatch to the main thread is safe. All
/// staging happens while the window is still invisible, so it can never
/// flash at a default spot on the wrong monitor, and the beacon never takes
/// input or focus: clicks pass through to whatever is underneath.
fn create_and_show(app: &AppHandle, label: &str, ripple: &ValidatedRipple) -> Result<(), String> {
    let window = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(PathBuf::from(LOCATE_RIPPLE_URL)),
    )
    .visible(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .focused(false)
    .always_on_top(true)
    .background_color(Color(0, 0, 0, 0))
    .build()
    .map_err(|error| format!("locate ripple overlay could not be created: {error}"))?;
    let staged = (|| {
        window
            .set_focusable(false)
            .map_err(|error| format!("locate ripple overlay could not drop focus: {error}"))?;
        window
            .set_size(PhysicalSize::new(ripple.width, ripple.height))
            .map_err(|error| format!("locate ripple overlay could not be sized: {error}"))?;
        window
            .set_position(PhysicalPosition::new(ripple.x, ripple.y))
            .map_err(|error| format!("locate ripple overlay could not be positioned: {error}"))?;
        window
            .set_ignore_cursor_events(true)
            .map_err(|error| format!("locate ripple overlay could not become click-through: {error}"))?;
        window
            .show()
            .map_err(|error| format!("locate ripple overlay could not be shown: {error}"))?;
        Ok(())
    })();
    if staged.is_err() {
        // Never leave a half-staged overlay behind.
        let _ = window.destroy();
    }
    staged
}

/// Shows one ripple beacon centered on the bar's physical rect. Replaces any
/// running ripple. Resolves `Ok(true)` once the waves are on screen; any
/// failure (invalid geometry, wedged or failed creation) is an `Err` and the
/// caller's in-window pulse is the fallback. The overlay destroys itself
/// after the requested lifetime.
#[tauri::command]
pub async fn show_locate_ripple(
    app: AppHandle,
    input: LocateRippleInput,
) -> Result<bool, String> {
    let ripple = input.validated()?;
    // One beacon at a time: a newer locate replaces the older ripple.
    close_current(&app);
    let label = next_label();
    let attempt = tokio::time::timeout(CREATE_TIMEOUT, async {
        create_and_show(&app, &label, &ripple)
    })
    .await;
    match attempt {
        Ok(Ok(())) => {
            *CURRENT.lock().unwrap() = Some(label.clone());
            // The parent owns the lifetime: the page performs no IPC, so a
            // crashed or hung overlay page can never delay its own teardown.
            // The generation suffix means this timer can only ever destroy
            // its own window, even after a replacement.
            let timer_app = app.clone();
            let timer_label = label.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(ripple.lifetime).await;
                destroy_label(&timer_app, &timer_label);
                let mut current = CURRENT.lock().unwrap();
                if current.as_deref() == Some(timer_label.as_str()) {
                    *current = None;
                }
            });
            Ok(true)
        }
        Ok(Err(error)) => {
            destroy_label(&app, &label);
            Err(error)
        }
        Err(_) => {
            // A wedged creation must not hold the locate flow. If the build
            // eventually completes late, the window is destroyed rather than
            // left on screen without an owner.
            let cleanup_app = app.clone();
            let cleanup_label = label.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(CREATE_TIMEOUT).await;
                destroy_label(&cleanup_app, &cleanup_label);
            });
            Err("locate ripple overlay creation timed out".to_string())
        }
    }
}

/// Destroys the current ripple, if any. Idempotent: a beacon that already
/// destroyed itself (its timer fired) has cleared the slot, so this is a
/// no-op. Uses destroy, not close: the app-wide CloseRequested handler hides
/// windows and keeps the app alive, which would leave an invisible overlay
/// alive.
#[tauri::command]
pub async fn close_locate_ripple(app: AppHandle) -> Result<(), String> {
    close_current(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(x: f64, y: f64, width: f64, height: f64, lifetime_ms: u64) -> LocateRippleInput {
        LocateRippleInput { x, y, width, height, lifetime_ms }
    }

    #[test]
    fn accepts_a_realistic_multi_monitor_rect() {
        // Negative coordinates (a monitor left of the primary) and a large
        // stage are valid; the bounds only reject garbage.
        assert!(input(-3840.0, -200.0, 2560.0, 1440.0, 2190).validated().is_ok());
        assert!(input(0.0, 0.0, 240.0, 240.0, 500).validated().is_ok());
        assert!(input(0.0, 0.0, 240.0, 240.0, 15_000).validated().is_ok());
    }

    #[test]
    fn rejects_non_finite_and_out_of_bounds_geometry() {
        for bad in [
            input(f64::NAN, 0.0, 240.0, 240.0, 2190),
            input(0.0, f64::INFINITY, 240.0, 240.0, 2190),
            input(0.0, 0.0, 0.0, 240.0, 2190),
            input(0.0, 0.0, 240.0, -5.0, 2190),
            input(0.0, 0.0, 20_000.0, 240.0, 2190),
            input(2_000_000.0, 0.0, 240.0, 240.0, 2190),
            input(0.0, 0.0, 240.0, 240.0, 100),
            input(0.0, 0.0, 240.0, 240.0, 60_000),
        ] {
            assert!(bad.validated().is_err(), "accepted {bad:?}");
        }
    }

    #[test]
    fn labels_carry_the_fixed_prefix_and_a_generation() {
        let first = next_label();
        let second = next_label();
        assert!(first.starts_with("locate-ripple-"));
        assert!(second.starts_with("locate-ripple-"));
        assert_ne!(first, second);
    }

    #[test]
    fn the_overlay_url_is_the_fixed_app_entry() {
        assert_eq!(LOCATE_RIPPLE_URL, "index.html?window=locate-ripple");
        assert!(LOCATE_RIPPLE_URL.starts_with("index.html"));
    }
}
