// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCATE_RIPPLE_MIN_STAGE,
  LOCATE_RIPPLE_RING_MS,
  LOCATE_RIPPLE_RING_STAGGER_MS,
  LOCATE_RIPPLE_TOTAL_MS,
  LOCATE_RIPPLE_URL,
  LOCATE_RIPPLE_WINDOW_PREFIX,
  closeLocateRipple,
  prefersReducedMotion,
  rippleOverlayGeometry,
  spawnLocateRipple,
} from "./locateRipple";

/**
 * The ripple overlay is the only window the floating bar ever shows beyond
 * itself, so its contract is pinned here: since v0.8.58 Rust owns the
 * overlay's whole lifecycle (fixed label prefix, app URL, window
 * configuration, geometry validation, self-destruction timer), and this
 * module only computes the stage geometry and calls the two narrow
 * commands. The webview never constructs a window.
 */

// vitest runs from the repository root; the jsdom environment rewrites
// import.meta.url, so the root comes from the process cwd.
const ROOT = process.cwd();

const mocks = vi.hoisted(() => {
  const invoke = vi.fn();
  return { invoke };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

let reducedMotion = false;

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(true);
  reducedMotion = false;
  window.matchMedia = ((query: string) =>
    ({ matches: reducedMotion, media: query })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("locate ripple geometry", () => {
  it("centers the overlay on the bar's center, in physical px", () => {
    const bar = { x: 100, y: 200, width: 520, height: 64 };
    const overlay = rippleOverlayGeometry(bar, 1);
    expect(Math.abs(overlay.x + overlay.width / 2 - (bar.x + bar.width / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(overlay.y + overlay.height / 2 - (bar.y + bar.height / 2))).toBeLessThanOrEqual(1);
  });

  it("keeps the physical stage size across monitor scale factors", () => {
    const bar = { x: 100, y: 200, width: 520, height: 64 };
    const one = rippleOverlayGeometry(bar, 1);
    const hidpi = rippleOverlayGeometry(bar, 2);
    // The bar occupies the same physical pixels on either monitor, so the
    // waves must span the same physical extent; only the logical size that
    // produces it changes.
    expect(Math.abs(hidpi.width - one.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(hidpi.height - one.height)).toBeLessThanOrEqual(2);
    expect(Math.abs(hidpi.x + hidpi.width / 2 - (one.x + one.width / 2))).toBeLessThanOrEqual(1);
  });

  it("gives the docked resting strip a full round stage", () => {
    const strip = rippleOverlayGeometry(
      { x: 400, y: 0, width: 520, height: 16 },
      1,
    );
    expect(strip.height).toBeGreaterThanOrEqual(LOCATE_RIPPLE_MIN_STAGE);
  });

  it("caps the wave reach for a very wide bar", () => {
    const wide = rippleOverlayGeometry(
      { x: 0, y: 0, width: 1600, height: 64 },
      1,
    );
    // reach caps at 1000 logical px, so the stage stays bounded: bar + 2×480.
    expect(wide.width).toBe(1600 + 960);
  });

  it("treats a missing scale factor as 1", () => {
    const bar = { x: 0, y: 0, width: 520, height: 64 };
    const fallback = rippleOverlayGeometry(bar, Number.NaN);
    const one = rippleOverlayGeometry(bar, 1);
    expect(fallback).toEqual(one);
  });
});

describe("spawnLocateRipple command contract", () => {
  it("asks Rust for one overlay with the computed physical rect and the wave lifetime", async () => {
    const shown = await spawnLocateRipple({ x: 80, y: 40, width: 520, height: 64 }, 1);
    expect(shown).toBe(true);
    const bounds = rippleOverlayGeometry({ x: 80, y: 40, width: 520, height: 64 }, 1);
    // The command takes one `input` struct, so the payload nests the fields
    // under `input`. Pinned to the exact shape; the Rust IPC test in
    // src-tauri/src/locate_ripple.rs sends the same payload through Tauri's
    // real IPC path.
    expect(mocks.invoke).toHaveBeenCalledWith("show_locate_ripple", {
      input: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        lifetimeMs: LOCATE_RIPPLE_TOTAL_MS,
      },
    });
  });

  it("leaves replacement to Rust: two spawns ask for two overlays and never close first", async () => {
    await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    const closes = mocks.invoke.mock.calls.filter(([command]) => command === "close_locate_ripple");
    const shows = mocks.invoke.mock.calls.filter(([command]) => command === "show_locate_ripple");
    // No webview-side close precedes a show: the two invokes would be
    // unordered and a late close could destroy the new overlay. Rust replaces
    // the running ripple inside show_locate_ripple.
    expect(closes).toHaveLength(0);
    expect(shows).toHaveLength(2);
    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual([
      "show_locate_ripple",
      "show_locate_ripple",
    ]);
  });

  it("reports failure when Rust refuses the overlay, leaving nothing behind", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "show_locate_ripple") throw new Error("denied");
      return undefined;
    });
    const shown = await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    expect(shown).toBe(false);
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "show_locate_ripple" ? false : undefined,
    );
    const refused = await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    expect(refused).toBe(false);
  });

  it("skips the overlay entirely under prefers-reduced-motion", async () => {
    reducedMotion = true;
    expect(prefersReducedMotion()).toBe(true);
    const shown = await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    expect(shown).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("closes through the Rust command and swallows its failure", async () => {
    closeLocateRipple();
    expect(mocks.invoke).toHaveBeenCalledWith("close_locate_ripple");
    mocks.invoke.mockRejectedValueOnce(new Error("gone"));
    expect(() => closeLocateRipple()).not.toThrow();
  });

  it("hands the overlay back to Rust when the page goes away", async () => {
    await spawnLocateRipple({ x: 0, y: 0, width: 520, height: 64 }, 1);
    mocks.invoke.mockClear();
    window.dispatchEvent(new Event("pagehide"));
    expect(mocks.invoke).toHaveBeenCalledWith("close_locate_ripple");
  });

  it("paces three staggered crests inside the total window", () => {
    const lastCrest =
      LOCATE_RIPPLE_RING_STAGGER_MS * 2 + LOCATE_RIPPLE_RING_MS;
    expect(LOCATE_RIPPLE_TOTAL_MS).toBeGreaterThanOrEqual(lastCrest);
  });
});

describe("the Rust owner of the overlay lifecycle", () => {
  const rust = readFileSync(join(ROOT, "src-tauri", "src", "locate_ripple.rs"), "utf8");
  const main = readFileSync(join(ROOT, "src-tauri", "src", "main.rs"), "utf8");

  it("fixes the same label prefix and app URL the frontend dispatch expects", () => {
    expect(rust).toContain(`pub const LOCATE_RIPPLE_WINDOW_PREFIX: &str = "${LOCATE_RIPPLE_WINDOW_PREFIX}";`);
    expect(rust).toContain(`pub const LOCATE_RIPPLE_URL: &str = "${LOCATE_RIPPLE_URL}";`);
  });

  it("registers both narrow commands and validates the geometry", () => {
    expect(main).toContain("locate_ripple::show_locate_ripple");
    expect(main).toContain("locate_ripple::close_locate_ripple");
    expect(rust).toContain("#[tauri::command]");
    expect(rust).toContain("async fn show_locate_ripple");
    expect(rust).toContain("async fn close_locate_ripple");
    expect(rust).toContain("fn validated");
    // The WebView2 deadlock guard: window creation only from async commands.
    expect(rust).not.toContain("run_on_main_thread_blocking");
  });

  it("never constructs a window from the webview side", () => {
    const source = readFileSync(join(ROOT, "src", "lib", "locateRipple.ts"), "utf8");
    expect(source).not.toContain("new WebviewWindow(");
    expect(source).not.toContain("@tauri-apps/api/webviewWindow");
    expect(source).not.toContain(".destroy()");
  });
});
