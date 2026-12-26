import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Startup-race guards (v0.8.56).
 *
 * Owner report on 0.8.55: "state not managed for field `handle` on command
 * `set_refresh_interval`. You must call `.manage()` before using this
 * command."
 *
 * Cause (confirmed in tauri 2.12.0 src/app.rs, fn setup): Tauri builds every
 * config window with create=true BEFORE it calls our .setup() hook. While
 * the second window is created, WebView2 pumps messages, so the first
 * webview can already invoke commands although main.rs has not yet run
 * runtime::start + app.manage(runtime_handle). Every command using
 * State<RuntimeHandle> is exposed, not only this one. The
 * FLOATING_VISIBLE_EVENT listener has the same problem: it is registered
 * after the windows exist.
 *
 * Fix: both windows carry "create": false in tauri.conf.json, and main.rs
 * builds them inside .setup() only after app.manage(runtime_handle), the
 * FloatingTrayItem manage, the tray, and the FLOATING_VISIBLE_EVENT
 * listener are all in place.
 *
 * These guards pin both halves of the fix so a regression cannot silently
 * reintroduce the race.
 */

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function read(relative: string): string {
  return readFileSync(join(ROOT, relative), "utf8");
}

describe("startup race fix (0.8.56)", () => {
  it("declares create:false on both config windows in tauri.conf.json", () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    expect(conf.app.windows).toHaveLength(2);
    for (const window of conf.app.windows) {
      expect(
        window.create,
        `window "${window.label}" must have "create": false so Tauri does not build it before .setup()`,
      ).toBe(false);
    }
    // The labels are unchanged: main first, floating-quota second.
    expect(conf.app.windows.map((w: { label: string }) => w.label)).toEqual([
      "main",
      "floating-quota",
    ]);
  });

  it("builds config windows in main.rs only after app.manage(runtime_handle) and after the FLOATING_VISIBLE_EVENT listener", () => {
    const main = read("src-tauri/src/main.rs");

    // The setup hook must manage the runtime handle before any window exists.
    const manageIndex = main.indexOf("app.manage(runtime_handle)");
    expect(manageIndex, "app.manage(runtime_handle) must exist in main.rs").toBeGreaterThanOrEqual(0);

    // The FLOATING_VISIBLE_EVENT listener must be registered before windows.
    const listenerIndex = main.indexOf("app.listen(FLOATING_VISIBLE_EVENT");
    expect(listenerIndex, "app.listen(FLOATING_VISIBLE_EVENT, ...) must exist in main.rs").toBeGreaterThanOrEqual(0);

    // The window-building call must come after both.
    const buildIndex = main.indexOf("build_config_windows(app.handle())");
    expect(buildIndex, "build_config_windows(app.handle()) must be called in setup").toBeGreaterThanOrEqual(0);

    expect(
      buildIndex,
      "build_config_windows must come after app.manage(runtime_handle)",
    ).toBeGreaterThan(manageIndex);
    expect(
      buildIndex,
      "build_config_windows must come after the FLOATING_VISIBLE_EVENT listener",
    ).toBeGreaterThan(listenerIndex);

    // The FloatingTrayItem manage must also precede window creation.
    const trayManageIndex = main.indexOf("app.manage(FloatingTrayItem");
    expect(trayManageIndex, "app.manage(FloatingTrayItem(...)) must exist").toBeGreaterThanOrEqual(0);
    expect(
      buildIndex,
      "build_config_windows must come after app.manage(FloatingTrayItem(...))",
    ).toBeGreaterThan(trayManageIndex);

    // show_main_window (for a non-hidden start) must come after the windows
    // are built, since it looks them up by label.
    const showIndex = main.indexOf("show_main_window(app.handle())", buildIndex);
    expect(
      showIndex,
      "show_main_window(app.handle()) must come after build_config_windows",
    ).toBeGreaterThan(buildIndex);
  });

  it("uses WebviewWindowBuilder::from_config inside build_config_windows, propagating errors with ?", () => {
    const main = read("src-tauri/src/main.rs");
    const helperStart = main.indexOf("fn build_config_windows");
    expect(helperStart, "fn build_config_windows must exist").toBeGreaterThanOrEqual(0);
    const helperEnd = main.indexOf("\nfn main()", helperStart);
    const helper = main.slice(helperStart, helperEnd);
    expect(helper).toContain("tauri::WebviewWindowBuilder::from_config(app, config)?.build()?");
    // Errors propagate with ?; no silent failure (no let _ =, no unwrap_or).
    expect(helper).not.toContain("let _ =");
    expect(helper).not.toContain("unwrap_or");
    expect(helper).not.toContain(".ok()");
  });
});
