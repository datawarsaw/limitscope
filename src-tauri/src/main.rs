// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod antigravity;
mod child_process;
mod claude_cli;
mod claude_live;
mod claude_live_lane;
mod claude_live_runtime;
mod claude_statusline;
mod claude_usage_cache;
mod codex;
mod codex_accounts;
mod codex_login;
mod cursor_grok_bot;
#[cfg(test)]
mod diagnostic_report;
#[cfg(test)]
mod ipc_window_authorization;
mod diagnostics;
mod floating_drag;
mod floating_monitor;
mod grok;
mod grok_bot;
mod history;
mod durable_file;
mod credential_identity;
mod http_body;
mod sqlite_snapshot;
#[cfg(test)]
mod store_safety_fixtures;
mod last_good;
mod local_data;
mod locate_ripple;
mod minimax_token_plan;
mod mistral;
mod notifications;
mod opencode_go;
mod opendesign;
mod pace;
mod provider_error;
mod provider_prefs;
mod qwen_token_plan;
mod reset_plausibility;
mod runtime;
mod secret_scrub;
mod usage_analytics;
mod usage_export;
mod usage_intelligence;
// The Codex rollout reader is retained on purpose: its records cannot be
// bound to the active session, so collection is disabled, but the parsing
// rules and their tests stay so the policy can be revisited without
// re-deriving them. Nothing in production calls into it.
#[allow(dead_code)]
mod usage_source_codex;
mod usage_source_opencode;
mod usage_source_zcode;
mod wallet;
mod wallet_deepseek;
mod wallet_perplexity;
mod wallet_prefs;
mod zai;
mod zcode_plans;
mod zcode_reset;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Listener, Manager,
};
use tauri_plugin_single_instance::init as single_instance_init;

const TRAY_SHOW_FLOATING_EVENT: &str = "tray://show-floating";
const TRAY_HIDE_FLOATING_EVENT: &str = "tray://hide-floating";
// The tray action that recovers a floating bar that is lost off-screen.
const TRAY_LOCATE_FLOATING_EVENT: &str = "tray://locate-floating";
// The floating webview announces visibility changes on this event so the
// tray label can mirror the persisted pref (A10 symmetry).
const FLOATING_VISIBLE_EVENT: &str = "floating://visible-changed";

// The autostart entry is registered with this argument (written into the
// HKCU Run key together with the exe path), so a launch triggered by Windows
// can be told apart from a manual launch by the process command line.
const AUTOSTART_ARG: &str = "--hidden";

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn show_floating_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("floating-quota") {
        // Show the utility bar without pulling the foreground app away.
        // Clearing focusable around show is the reliable Windows path for
        // that; it is restored immediately so a later click can take focus.
        let _ = window.set_focusable(false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focusable(true);
    }
}

/// Brings the floating bar back into view without restarting the app.
///
/// The bar is a single window that is never re-created: the tray action
/// shows it, and asks the webview to reconcile its placement against the
/// current monitor topology. The webview owns the placement, so it owns the
/// recovery too; the tray only makes the window visible and asks.
fn locate_floating_window(app: &tauri::AppHandle) {
    show_floating_window(app);
    let _ = app.emit(TRAY_LOCATE_FLOATING_EVENT, ());
}

/// A10: one tray item mirrors the floating bar's visibility state; the label
/// is the user-visible contract (and is pinned by tests together with the
/// event names the webview listeners share).
fn floating_menu_label(visible: bool) -> &'static str {
    if visible {
        "Hide floating quota bar"
    } else {
        "Show floating quota bar"
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum FloatingTrayAction {
    Show,
    Hide,
}

/// The toggle decision follows the floating window's real visibility, never
/// the menu label: a stale announcement can only leave a stale label, never
/// a wrong action.
fn floating_tray_action(window_visible: bool) -> FloatingTrayAction {
    if window_visible {
        FloatingTrayAction::Hide
    } else {
        FloatingTrayAction::Show
    }
}

fn floating_window_visible(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("floating-quota")
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

struct FloatingTrayItem(MenuItem<tauri::Wry>);

fn set_tray_floating_label(app: &tauri::AppHandle, visible: bool) {
    if let Some(state) = app.try_state::<FloatingTrayItem>() {
        let _ = state.0.set_text(floating_menu_label(visible));
    }
}

#[tauri::command]
fn open_main_window(app: tauri::AppHandle) {
    show_main_window(&app);
}

fn launched_from_autostart(argv: &[String]) -> bool {
    argv.iter().any(|arg| arg == AUTOSTART_ARG)
}

/// Builds every config-declared window in config order.
///
/// Both windows carry `"create": false` in tauri.conf.json, so Tauri does
/// not create them before the setup hook runs. They are built here, only
/// after every piece of managed state (the runtime handle, the tray item)
/// and every event listener is registered: a webview that exists earlier
/// can invoke commands while the message pump runs, and every command that
/// reads `State<RuntimeHandle>` would fail with "state not managed".
fn build_config_windows(app: &tauri::AppHandle) -> tauri::Result<()> {
    let configs = app.config().app.windows.clone();
    for config in &configs {
        tauri::WebviewWindowBuilder::from_config(app, config)?.build()?;
    }
    Ok(())
}

fn main() {
    // `LimitScope.exe --claude-statusline-ingest` is the opt-in Claude Code
    // statusLine command: it must run and exit before any window, plugin or
    // single-instance machinery exists, and it never prints anything.
    let args = std::env::args().collect::<Vec<_>>();
    if let Some(code) = claude_statusline::run_cli_if_requested(&args) {
        std::process::exit(code);
    }
    let start_hidden = launched_from_autostart(&args);

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            codex::get_codex_usage,
            codex_login::relogin_codex_account,
            opencode_go::get_opencode_go_usage,
            zai::get_zai_usage,
            antigravity::get_antigravity_usage,
            grok::get_grok_usage,
            grok_bot::refresh_grok_bot_usage,
            opendesign::refresh_opendesign_usage,
            claude_statusline::get_claude_statusline_setup,
            claude_cli::refresh_claude_usage,
            claude_cli::refresh_claude_native_quota,
            open_main_window,
            locate_ripple::show_locate_ripple,
            locate_ripple::close_locate_ripple,
            floating_drag::attach_floating_drag_lifecycle,
            floating_drag::detach_floating_drag_lifecycle,
            floating_drag::restore_floating_drag_origin,
            floating_monitor::attach_floating_monitor_observer,
            floating_monitor::detach_floating_monitor_observer,
            runtime::get_runtime_snapshot,
            runtime::request_refresh,
            runtime::request_wallet_refresh,
            runtime::request_refresh_on_reconnect,
            runtime::set_refresh_interval,
            runtime::set_quota_notifications_enabled,
            runtime::set_wallet_monitoring,
            runtime::set_provider_monitoring,
            runtime::get_operational_settings,
            runtime::get_codex_accounts,
            runtime::set_codex_accounts,
            history::get_history,
            history::get_history_range,
            usage_analytics::get_usage_analytics,
            usage_intelligence::get_usage_intelligence,
            usage_intelligence::set_usage_intelligence_enabled,
            usage_intelligence::clear_usage_intelligence,
            history::clear_history,
            history::import_legacy_history,
            local_data::clear_provider_cache,
            diagnostics::export_diagnostics,
            usage_export::pick_usage_export_directory,
            usage_export::export_usage_history
        ])
        // Must be the first registered plugin: relaunching the app focuses the
        // existing process instead of starting a second one.
        .plugin(single_instance_init(|app, argv, _cwd| {
            // An autostart relaunch while the app is already running must not
            // pop the dashboard open; it stays in the tray.
            if !launched_from_autostart(&argv) {
                show_main_window(app);
            }
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("LimitScope")
                .arg(AUTOSTART_ARG)
                .build(),
        )
        // Native delivery for the runtime's threshold notifications; the
        // webviews never send notifications themselves.
        .plugin(tauri_plugin_notification::init())
        // Rust-owned save dialog for the redacted diagnostics bundle. The
        // webview never sees or supplies an output path.
        .plugin(tauri_plugin_dialog::init())
        // Signed production updater: process relaunch plus the update check
        // plugin; the feed URL and public key live in tauri.conf.json.
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            // The shared provider runtime starts with the app (its scheduler
            // owns the refresh interval timer from now on); both webviews are
            // snapshot consumers.
            let runtime_handle = runtime::start(app.handle().clone());
            app.manage(runtime_handle);

            let open = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
            // A10: the tray exposes Show/Hide symmetrically as one item whose
            // label mirrors the floating window's visibility — including when
            // the main window is hidden.
            let floating_visible = floating_window_visible(app.handle());
            let floating = MenuItem::with_id(
                app,
                "toggle-floating",
                floating_menu_label(floating_visible),
                true,
                None::<&str>,
            )?;
            app.manage(FloatingTrayItem(floating.clone()));
            let refresh = MenuItem::with_id(app, "refresh", "Refresh", true, None::<&str>)?;
            // Phase B: one action to find a floating bar that a display
            // sleep or a monitor reconnection left off-screen. It never
            // creates a second window — it shows the existing one and asks
            // the webview to reconcile its placement.
            let locate = MenuItem::with_id(
                app,
                "locate-floating",
                "Locate Floating Bar",
                true,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(
                app,
                &[&open, &floating, &locate, &refresh, &separator, &quit],
            )?;

            TrayIconBuilder::with_id("main")
                .icon(
                    app.default_window_icon()
                        .expect("bundle icon is required for the tray icon")
                        .clone(),
                )
                .tooltip("LimitScope")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "toggle-floating" => {
                        if floating_tray_action(floating_window_visible(app))
                            == FloatingTrayAction::Hide
                        {
                            if let Some(window) = app.get_webview_window("floating-quota") {
                                let _ = window.hide();
                            }
                            let _ = app.emit(TRAY_HIDE_FLOATING_EVENT, ());
                            set_tray_floating_label(app, false);
                        } else {
                            show_floating_window(app);
                            let _ = app.emit(TRAY_SHOW_FLOATING_EVENT, ());
                            set_tray_floating_label(app, true);
                        }
                    }
                    "refresh" => {
                        // The shared runtime is the only refresh owner: the
                        // tray acts on it directly; snapshot events tell the
                        // webviews what changed.
                        app.state::<runtime::RuntimeHandle>().request_refresh();
                    }
                    "locate-floating" => locate_floating_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // Left click opens the window; the context menu is reserved
                    // for right click on Windows.
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // The floating webview announces every visibility change it owns
            // (self-hide, close request, tray echo, initial restore) so the
            // tray label stays truthful without polling (A10).
            let label_handle = app.handle().clone();
            app.listen(FLOATING_VISIBLE_EVENT, move |event| {
                let visible = match event.payload() {
                    "true" => true,
                    "false" => false,
                    _ => return,
                };
                set_tray_floating_label(&label_handle, visible);
            });

            // Startup-race fix (0.8.56): both windows have "create": false in
            // tauri.conf.json, so Tauri did not build them before this hook.
            // They are built only now — after the runtime handle, the tray
            // item and the FLOATING_VISIBLE_EVENT listener are all in place —
            // so no webview can invoke a State<RuntimeHandle> command before
            // app.manage(runtime_handle) has run.
            build_config_windows(app.handle())?;

            // Both windows are built hidden (tauri.conf.json "visible":
            // false). A manual launch shows the main window here; an
            // autostart launch stays in the tray.
            if !start_hidden {
                show_main_window(app.handle());
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the app alive in the tray.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running LimitScope");
}

#[cfg(test)]
mod tray_symmetry_tests {
    use super::{
        floating_menu_label, floating_tray_action, FloatingTrayAction,
        FLOATING_VISIBLE_EVENT, TRAY_HIDE_FLOATING_EVENT, TRAY_LOCATE_FLOATING_EVENT,
        TRAY_SHOW_FLOATING_EVENT,
    };

    #[test]
    fn tray_label_mirrors_floating_visibility() {
        assert_eq!(floating_menu_label(false), "Show floating quota bar");
        assert_eq!(floating_menu_label(true), "Hide floating quota bar");
    }

    #[test]
    fn tray_action_follows_real_window_state_not_the_label() {
        assert_eq!(floating_tray_action(false), FloatingTrayAction::Show);
        assert_eq!(floating_tray_action(true), FloatingTrayAction::Hide);
    }

    #[test]
    fn event_names_match_the_webview_listeners() {
        assert_eq!(TRAY_SHOW_FLOATING_EVENT, "tray://show-floating");
        assert_eq!(TRAY_HIDE_FLOATING_EVENT, "tray://hide-floating");
        assert_eq!(FLOATING_VISIBLE_EVENT, "floating://visible-changed");
        assert_eq!(TRAY_LOCATE_FLOATING_EVENT, "tray://locate-floating");
    }

    #[test]
    fn hide_and_quit_stay_distinct_menu_names() {
        let hide = floating_menu_label(true);
        let show = floating_menu_label(false);
        assert_ne!(hide, show);
        assert!(hide.starts_with("Hide "));
        assert!(show.starts_with("Show "));
    }

    #[test]
    fn the_locate_action_has_its_own_distinct_menu_name() {
        // The tray's locate entry must not read like the show/hide toggle:
        // it is a recovery action, not a visibility toggle.
        let locate = "Locate Floating Bar";
        assert_ne!(locate, floating_menu_label(true));
        assert_ne!(locate, floating_menu_label(false));
        assert_ne!(locate, "Refresh");
        assert_ne!(locate, "Open");
    }
}

