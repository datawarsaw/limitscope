import { invoke } from "@tauri-apps/api/core";

/**
 * The locate beacon's water ripple.
 *
 * The waves must spread past the floating bar's own window bounds, and that
 * window is sized exactly to the bar, so the ripple cannot live there. It is
 * drawn in a temporary transparent overlay window instead: created for one
 * beacon, click-through, focusless, always on top, and destroyed as soon as
 * the last crest fades.
 *
 * Since v0.8.58 the overlay's whole lifecycle is owned by Rust
 * (src-tauri/src/locate_ripple.rs): this module only computes the stage
 * geometry and asks the two narrow commands `show_locate_ripple` /
 * `close_locate_ripple` to create or destroy the overlay. The commands fix
 * the label prefix, the app URL and the window configuration, and validate
 * the geometry, so the webview never creates or destroys a window itself
 * and holds no window-management capability for it. Nothing is ever reused,
 * so a failed animation cannot leave a stale window behind: Rust destroys
 * what it created on every path that stops early, and a newer locate
 * replaces the older ripple instead of stacking windows.
 *
 * The overlay page reuses the app's single HTML entry with a query param;
 * the surface dispatch (main.tsx) routes the window's label here. The page
 * itself performs no IPC at all.
 */

/** Label prefix of the overlay window; a generation suffix keeps repeated
 * locates from colliding with a window that is still being destroyed.
 * Owned by the Rust command; mirrored here for the surface dispatch and the
 * contract tests. */
export const LOCATE_RIPPLE_WINDOW_PREFIX = "locate-ripple";

/** The overlay page: the shared entry, dispatched to the ripple surface.
 * Owned by the Rust command; mirrored here for the contract tests. */
export const LOCATE_RIPPLE_URL = "index.html?window=locate-ripple";

/** How long one wave lives, and how far the next crest trails it. */
export const LOCATE_RIPPLE_RING_MS = 1600;
export const LOCATE_RIPPLE_RING_STAGGER_MS = 220;
export const LOCATE_RIPPLE_RING_COUNT = 3;

/**
 * When the overlay is destroyed: after the last crest has finished fading,
 * plus a small tail so the fade is never cut by the window going away.
 * Sent to the Rust command as the overlay's lifetime.
 */
export const LOCATE_RIPPLE_TOTAL_MS =
  LOCATE_RIPPLE_RING_STAGGER_MS * (LOCATE_RIPPLE_RING_COUNT - 1) +
  LOCATE_RIPPLE_RING_MS +
  150;

/**
 * The overlay stage is never smaller than this (logical px), so the docked
 * resting strip — 16px tall — still gets a round pool for its waves.
 */
export const LOCATE_RIPPLE_MIN_STAGE = 240;

/**
 * The overlay rectangle, in physical px, centered on the bar's center.
 *
 * The last wave reaches about 1.5× the bar's width (clamped to a floor and
 * a ceiling), so the ripple reads at any bar size without flooding a whole
 * monitor. The waves fade to fully transparent at the end of their
 * expansion, so the stage only has to contain the visible portion — a crest
 * that is invisible cannot clip visibly.
 */
export function rippleOverlayGeometry(
  bar: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
): { x: number; y: number; width: number; height: number } {
  const scale =
    Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const barWidth = Math.max(0, bar.width) / scale;
  const barHeight = Math.max(0, bar.height) / scale;
  const reach = Math.min(1000, Math.max(320, barWidth * 1.5));
  const margin = reach * 0.48;
  const width = Math.round((barWidth + margin * 2) * scale);
  const height = Math.round(
    Math.max(barHeight + margin * 2, LOCATE_RIPPLE_MIN_STAGE) * scale,
  );
  const centerX = bar.x + Math.max(0, bar.width) / 2;
  const centerY = bar.y + Math.max(0, bar.height) / 2;
  return {
    x: Math.round(centerX - width / 2),
    y: Math.round(centerY - height / 2),
    width,
    height,
  };
}

/**
 * The beacon is motion; a user who asked the OS for reduced motion gets the
 * in-window static highlight instead of the waves.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

let pagehideHooked = false;

/**
 * Destroys the current ripple, if any. Idempotent: a beacon that already
 * destroyed itself (its Rust-side timer fired) has cleared the slot, so this
 * is a no-op there. Fire-and-forget: a dev reload of the floating page must
 * not wait on the IPC round-trip before going away.
 */
export function closeLocateRipple(): void {
  void invoke("close_locate_ripple").catch(() => {});
}

/**
 * Shows one ripple beacon centered on the bar's physical rect.
 *
 * Resolves false when the overlay cannot be created, positioned or shown —
 * the caller's in-window pulse is the fallback and always runs. Resolves
 * true once the waves are on screen; Rust then destroys the overlay after
 * LOCATE_RIPPLE_TOTAL_MS.
 */
export async function spawnLocateRipple(
  bar: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
): Promise<boolean> {
  if (prefersReducedMotion()) return false;
  // No close-before-show here: the two invokes would be unordered, and a late
  // close could destroy the overlay this spawn just created. Rust replaces the
  // running ripple inside show_locate_ripple (the slot is reserved before
  // creation), so replacement needs no webview-side close. The pagehide close
  // below stays.
  if (!pagehideHooked && typeof window !== "undefined") {
    // A dev reload of the floating page would orphan the overlay; hand it
    // back to Rust before going away.
    pagehideHooked = true;
    window.addEventListener("pagehide", () => closeLocateRipple(), {
      once: true,
    });
  }
  const bounds = rippleOverlayGeometry(bar, scaleFactor);
  try {
    // The command takes one `input` struct argument, so the fields nest under
    // `input`; pinned by src-tauri/src/locate_ripple.rs's IPC test and by the
    // contract test in locateRipple.test.ts.
    const shown = await invoke<boolean>("show_locate_ripple", {
      input: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        lifetimeMs: LOCATE_RIPPLE_TOTAL_MS,
      },
    });
    return shown === true;
  } catch {
    return false;
  }
}
