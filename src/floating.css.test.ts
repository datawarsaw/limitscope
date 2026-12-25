import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_DETAIL_CARD_WIDTH,
  DETAIL_CARD_WIDTH,
  DOCK_FLAME_SIZE,
  DOCK_HEIGHT,
  DOCK_METER_TOP,
} from "./lib/floatingQuota";
import { HALO_REMAINING_QUOTA_SCALE } from "./lib/quotaPresentation";

const css = readFileSync(new URL("./floating.css", import.meta.url), "utf8");

describe("floating quota bar accessibility guards", () => {
  it("keeps a visible focus ring on the compact controls", () => {
    expect(css).toContain(".fq-item:focus-visible");
    expect(css).toContain(".fq-actions button:focus-visible");
    expect(css).toContain(".fq-menu button:focus-visible");
    expect(css).toContain("outline: 2px solid var(--teal)");
  });

  it("drops motion under prefers-reduced-motion", () => {
    const block = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\n\}/,
    );
    expect(block).not.toBeNull();
    expect(block?.[0]).toContain(".fq-meter-fill");
    expect(block?.[0]).toContain("transition: none");
    expect(block?.[0]).toContain(".fq-popover");
    expect(block?.[0]).toContain(".fq-menu");
    expect(block?.[0]).toContain("animation: none");

    const motion = css.indexOf("transition: width 240ms ease");
    const enter = css.indexOf("animation: fq-in 120ms ease");
    const overrides = css.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(overrides).toBeGreaterThan(motion);
    expect(overrides).toBeGreaterThan(enter);
  });

  it("paints the shell from shared theme tokens", () => {
    expect(css).toContain("background: var(--card)");
    expect(css).toContain("border: 1px solid var(--card-border)");
    expect(css).toContain("background: var(--bar-track)");
    expect(css).toContain("color: var(--text)");
    expect(css).not.toContain("data-theme=\"graphite\"");
  });

  it("keeps the floating surface free of backdrop-filter", () => {
    // The floating window sits over the desktop, not over page content, so a
    // blur never renders anything through the transparent WebView2.
    expect(css).not.toContain("backdrop-filter");
  });

  it("keeps the floating document unscrollable so the pill can never scroll away", () => {
    // The window grows to the measured card instead; an overflow must clip,
    // never scroll the bar out of the viewport.
    expect(css).toMatch(
      /html\[data-window="floating"\],\s*\nhtml\[data-window="floating"\] body \{\s*\n  overflow: hidden;/,
    );
  });

  it("keeps the collapsed shell inside a drag-capable frame", () => {
    expect(css).toContain("height: 56px");
    const rootBlock = css.match(/\.fq-root \{[^}]*\}/)?.[0] ?? "";
    expect(rootBlock).toContain("padding: 4px");
    const noDragRules = css
      .split("}")
      .filter((rule) => rule.includes("app-region: no-drag"))
      .join("\n");
    expect(noDragRules).toContain(".fq-shell .fq-item");
    expect(noDragRules).toContain(".fq-popover");
    expect(noDragRules).not.toContain("fq-grip");
  });

  it("paints the grab band from shared theme tokens", () => {
    const gripBlock = css.match(/\.fq-grip::before \{[^}]*\}/)?.[0] ?? "";
    expect(gripBlock).toContain("var(--text-faint)");
  });
});

describe("floating quota bar motion guards", () => {
  it("glides the active selector while visible and keeps it inert to input", () => {
    const block = css.match(/\.fq-active \{[^}]*\}/)?.[0] ?? "";
    expect(block).toContain("position: absolute");
    expect(block).toContain("pointer-events: none");
    expect(block).toContain("transition: opacity 140ms ease");
    const onBlock = css.match(/\.fq-active\[data-on="true"\] \{[^}]*\}/)?.[0] ?? "";
    expect(onBlock).toContain("opacity: 1");
    expect(onBlock).toContain("transform 180ms ease-out");
    expect(onBlock).toContain("width 180ms ease-out");
  });

  it("eases the semantic quota color between Halo bands", () => {
    expect(css).toContain("@property --fq-quota");
    expect(css).toContain('syntax: "<color>"');
    expect(css).toContain("inherits: true");
    expect(css).toContain("transition: --fq-quota 240ms ease");
  });

  it("eases the quota color inside a card and never across a provider switch", () => {
    // The card is re-keyed per provider, so it is the only element that can
    // own the color transition: a new provider mounts at its own band.
    const cardBlock = css.match(/\.fq-card \{[^}]*\}/)?.[0] ?? "";
    expect(cardBlock).toContain("transition: --fq-quota 240ms ease");
    // The popover root survives a switch; easing the color there painted the
    // incoming card in the outgoing provider's color for 240ms.
    const popoverBlock = css.match(/\.fq-popover \{[^}]*\}/)?.[0] ?? "";
    expect(popoverBlock).not.toContain("--fq-quota");
    expect(popoverBlock).toContain("translate 180ms ease-out");
    // Same-provider quota updates still ease on the meter that carries them.
    const meterBlock = css.match(/\.fq-meter \{[^}]*\}/)?.[0] ?? "";
    expect(meterBlock).toContain("transition: --fq-quota 240ms ease");
  });

  it("glides the card between segments and crossfades its content per provider", () => {
    const popover = css.match(/\.fq-popover \{[^}]*\}/)?.[0] ?? "";
    expect(popover).toContain("translate: var(--fq-align, 0px) 0");
    expect(popover).toContain("translate 180ms ease-out");
    expect(popover).toContain("animation: fq-in 120ms ease");
    expect(css).toContain(".fq-card {");
    expect(css).toContain("animation: fq-swap 140ms ease");
  });

  it("fades the card out on close without taking input", () => {
    const exiting = css.match(/\.fq-popover\.is-exiting \{[^}]*\}/)?.[0] ?? "";
    expect(exiting).toContain("animation: fq-out 120ms ease forwards");
    expect(exiting).toContain("pointer-events: none");
  });

  it("drops all of the new motion under prefers-reduced-motion", () => {
    const block = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\n\}/,
    )?.[0];
    expect(block).not.toBeNull();
    expect(block).toContain(".fq-active[data-on=\"true\"]");
    expect(block).toContain(".fq-item");
    expect(block).toContain(".fq-meter");
    expect(block).toContain(".fq-card");
    expect(block).toContain(".fq-popover.is-exiting");
    expect(block).toContain("transition: none");
    expect(block).toContain("animation: none");
  });

  it("marks the recovered bar with a locate pulse that reduced motion switches off", () => {
    // The pulse is a short outline on the shell and on the resting strip:
    // the docked bar is the hardest to spot on a wide desktop, so both
    // surfaces must announce themselves.
    expect(css).toContain('.fq-root[data-locate-pulse="true"] .fq-shell');
    expect(css).toContain('.fq-root[data-locate-pulse="true"] .fq-dock-strip');
    expect(css).toContain("@keyframes fq-locate-pulse");
    // It must not resize or move the bar: an outline only.
    const keyframes =
      css.match(/@keyframes fq-locate-pulse \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(keyframes).toContain("box-shadow");
    expect(keyframes).not.toContain("transform");
    expect(keyframes).not.toContain("width");
    expect(keyframes).not.toContain("height");
    // The pulse must be declared before the reduced-motion block, so that
    // block can switch it off.
    expect(css.indexOf("@keyframes fq-locate-pulse")).toBeLessThan(
      css.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
  });
});

describe("locate ripple beacon guards", () => {
  it("spreads the locate beacon as three staggered waves in an inert stage", () => {
    const stage = css.match(/\.locate-ripple-stage \{[^}]*\}/)?.[0] ?? "";
    expect(stage).toContain("position: fixed");
    expect(stage).toContain("pointer-events: none");
    const ring = css.match(/\.locate-ripple-ring \{[^}]*\}/)?.[0] ?? "";
    expect(ring).toContain("border-radius: 50%");
    expect(ring).toContain("animation: locate-ripple-wave 1600ms");
    expect(ring).toContain("opacity: 0");
    // Three crests, trailing one another; the total stays inside the
    // 1.5–2.5s window the locate beacon promises.
    expect(css).toContain(".locate-ripple-ring-2");
    expect(css).toContain(".locate-ripple-ring-3");
    expect(css).toContain("animation-delay: 220ms");
    expect(css).toContain("animation-delay: 440ms");
    const wave =
      css.match(/@keyframes locate-ripple-wave \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(wave).toContain("scale(1)");
    expect(wave).toContain("opacity: 0");
    // Declared before the reduced-motion block, so that block can switch
    // the waves off.
    expect(css.indexOf(".locate-ripple-ring")).toBeLessThan(
      css.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
  });

  it("keeps a still locate cue and no waves under prefers-reduced-motion", () => {
    const block = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\n\}/,
    )?.[0];
    expect(block).not.toBeNull();
    expect(block).toContain(".locate-ripple-ring");
    // The crest the in-window pulse would have drawn is held still instead:
    // motion off must not mean locate off.
    expect(block).toContain("0 0 0 2px var(--teal)");
  });
});

describe("floating quota bar semantic color guards", () => {
  const QUOTA_LEVELS: ReadonlyArray<readonly [string, string | null]> = [
    ...HALO_REMAINING_QUOTA_SCALE.map(
      (band) => [band.level, band.color] as const,
    ),
    ["unavailable", null],
  ];

  it.each(QUOTA_LEVELS)(
    "maps the %s quota level for both the segment and its card",
    (level) => {
      expect(css).toContain(`.fq-item[data-quota="${level}"]`);
      expect(css).toContain(`.fq-card[data-quota="${level}"]`);
    },
  );

  it("scopes the card's quota bands to the re-keyed card, not the popover root", () => {
    expect(css).not.toContain(".fq-popover[data-quota=");
  });

  it("paints the six Halo bands with the approved hex values; unavailable stays muted", () => {
    for (const band of HALO_REMAINING_QUOTA_SCALE) {
      const block =
        css.match(
          new RegExp(`\\.fq-item\\[data-quota="${band.level}"\\][\\s\\S]*?\\}`),
        )?.[0] ?? "";
      expect(block).toContain(band.color);
    }
    const unavailableBlock =
      css.match(/\.fq-item\[data-quota="unavailable"\][\s\S]*?\}/)?.[0] ?? "";
    expect(unavailableBlock).toContain("var(--text-faint)");
    // Both percent readouts share the semantic scale; the meter fill shares
    // it through the Halo gradient guarded below.
    expect(css).toContain("color: var(--fq-quota, var(--green))");
  });

  it("fills every meter with the Halo tonal gradient over a quiet dark track", () => {
    const fillBlock = css.match(/\.fq-meter-fill \{[^}]*\}/)?.[0] ?? "";
    expect(fillBlock).toContain("linear-gradient(");
    expect(fillBlock).toContain("90deg");
    expect(fillBlock).toContain(
      "color-mix(in oklab, var(--fq-quota, var(--green)) 55%, transparent)",
    );
    const trackBlock = css.match(/\.fq-meter \{[^}]*\}/)?.[0] ?? "";
    expect(trackBlock).toContain("height: 3px");
    expect(trackBlock).toContain("background: var(--bar-track)");
    expect(trackBlock).toContain("border-radius: 99px");
  });

  it("makes the primary card meter the strongest — taller, and the only glow", () => {
    const primaryBlock = css.match(/\.fq-meter-primary \{[^}]*\}/)?.[0] ?? "";
    expect(primaryBlock).toContain("height: 6px");
    expect(primaryBlock).toContain("box-shadow: 0 0 6px -2px");
    expect(primaryBlock).toContain(
      "color-mix(in oklab, var(--fq-quota, var(--green)) 30%, transparent)",
    );
    // Secondary meters stay thin and quiet: same ramp, no glow.
    const rowBlock = css.match(/\.fq-meter-row \{[^}]*\}/)?.[0] ?? "";
    expect(rowBlock).toContain("height: 3px");
    expect(rowBlock).not.toContain("box-shadow");
  });

  it("keeps provider identity on muted marks instead of status colors", () => {
    const markBlock = css.match(/\.fq-mark \{[^}]*\}/)?.[0] ?? "";
    expect(markBlock).toContain("var(--text-dim)");
    // No provider-specific accent variables remain on the floating surface.
    expect(css).not.toContain("--fq-accent");
    expect(css).not.toContain('[data-provider="openai-codex"]');
    expect(css).not.toContain('[data-provider="zai"]');
    expect(css).not.toContain('[data-provider="opencode-go"]');
    expect(css).not.toContain('[data-provider="antigravity"]');
  });

  it("hands the collapsed and expanded marks the same inherited tone", () => {
    // Both mark slots must resolve their currentColor fill from the SAME
    // token, so the 16px collapsed mark and the 14px expanded mark cannot
    // drift into two different tones of the same muted grey. A literal
    // colour or an opacity overlay here would break that, and would break
    // the theme switch with it.
    const markBlock = css.match(/\.fq-mark \{[^}]*\}/)?.[0] ?? "";
    const popoverBlock = css.match(/\.fq-popover-mark \{[^}]*\}/)?.[0] ?? "";
    expect(markBlock).toContain("color: var(--text-dim)");
    expect(popoverBlock).toContain("color: var(--text-dim)");

    // The mark slots stay colour sources, not colour painters: no fill is
    // forced on the marks, so the inherited tone is the only tone in play.
    expect(css).not.toMatch(/\.fq-mark svg \{[^}]*fill:/);
    expect(css).not.toMatch(/\.fq-popover-mark svg \{[^}]*fill:/);
    expect(css).not.toMatch(/\.fq-mark[^{]*\{[^}]*opacity:/);
  });

  it("gives the provider mark its published collapsed and expanded sizes", () => {
    // The marks are monochrome silhouettes, so their size is the whole
    // legibility budget: 16px on the collapsed segment, 14px on the
    // expanded card. The Mistral mark's ten pixels have to survive both,
    // and they carry the inherited tone at both sizes, so the sizes are
    // pinned here rather than left to drift.
    const markBlock = css.match(/\.fq-mark svg \{[^}]*\}/)?.[0] ?? "";
    expect(markBlock).toContain("width: 16px");
    expect(markBlock).toContain("height: 16px");

    const popoverBlock = css.match(/\.fq-popover-mark svg \{[^}]*\}/)?.[0] ?? "";
    expect(popoverBlock).toContain("width: 14px");
    expect(popoverBlock).toContain("height: 14px");
  });

  it("keeps the collapsed bar countdown-free; secondary windows and account stay styled", () => {
    expect(css).not.toContain(".fq-reset");
    expect(css).toContain(".fq-windows");
    const accountBlock =
      css.match(/\.fq-popover-account \{[^}]*\}/)?.[0] ?? "";
    expect(accountBlock).toContain("var(--text-faint)");
    expect(accountBlock).toContain("font-size: 11px");
  });
});

describe("resting dock guards", () => {
  // floatingQuota.ts computes the strip's meter positions from these exact
  // layout constants; if any of them drifts, the resting meters drift off
  // the revealed bar's meters and the geometry tests lie.
  it("keeps the meter geometry sources aligned with floatingQuota.ts", () => {
    const rootBlock = css.match(/\.fq-root \{[^}]*\}/)?.[0] ?? "";
    expect(rootBlock).toContain("padding: 4px");
    expect(rootBlock).toContain("position: relative");
    const shellBlock = css.match(/\.fq-shell \{[^}]*\}/)?.[0] ?? "";
    expect(shellBlock).toContain("border: 1px solid var(--card-border)");
    expect(shellBlock).toContain("padding: 4px");
    expect(shellBlock).toContain("gap: 2px");
    const gripBlock = css.match(/\.fq-grip \{[^}]*\}/)?.[0] ?? "";
    expect(gripBlock).toContain("width: 12px");
    const itemBlock = css.match(/\.fq-item \{[^}]*\}/)?.[0] ?? "";
    expect(itemBlock).toContain("padding: 8px 10px");
    expect(itemBlock).toContain("grid-template-columns: 22px minmax(0, 1fr)");
    expect(itemBlock).toContain("column-gap: 8px");
  });

  it("paints a faint resting surface across the window's dock footprint", () => {
    const stripBlock = css.match(/\.fq-dock-strip \{[^}]*\}/)?.[0] ?? "";
    expect(stripBlock).toContain("position: absolute");
    // The strip takes the window's width, which is the active bar's width
    // for the same visible providers; only the height is a resting constant.
    expect(stripBlock).toContain("box-sizing: border-box");
    expect(stripBlock).toContain("width: 100%");
    expect(stripBlock).not.toContain("width: 600px");
    expect(stripBlock).toContain(`height: ${DOCK_HEIGHT}px`);
    // Perceptible on a black desktop, still minimal: a barely-there fill and
    // one hairline round the footprint.
    expect(stripBlock).toContain("background: rgba(255, 255, 255, 0.04)");
    // The hairline is an outline, not a border: a border would inset the
    // padding box and shift every resting meter 1px off the revealed bar's
    // meter it must land on.
    expect(stripBlock).toContain("outline: 1px solid rgba(255, 255, 255, 0.08)");
    expect(stripBlock).toContain("outline-offset: -1px");
    expect(stripBlock).not.toContain("border: 1px solid");
    // No glow on the resting surface — the primary card meter keeps the only
    // shadow on the floating surface.
    expect(stripBlock).not.toContain("box-shadow");
  });

  it("renders the resting dock as a bare 3px meter strip", () => {
    const meterBlock = css.match(/\.fq-dock-meter \{[^}]*\}/)?.[0] ?? "";
    expect(meterBlock).toContain("height: 3px");
    expect(meterBlock).toContain(`top: ${DOCK_METER_TOP}px`);
    // No glow on the resting meters — the primary card meter keeps the only
    // one, and the strip never shows it.
    expect(meterBlock).not.toContain("box-shadow");
    const sepBlock = css.match(/\.fq-dock-sep \{[^}]*\}/)?.[0] ?? "";
    expect(sepBlock).toContain("width: 1px");
    expect(sepBlock).toContain("height: 5px");
    expect(sepBlock).toContain("var(--divider)");
  });

  it("paints the use-first flame as an inert 10px marker with no motion of its own", () => {
    const flameBlock = css.match(/\.fq-dock-flame \{[^}]*\}/)?.[0] ?? "";
    expect(flameBlock).toContain("position: absolute");
    expect(flameBlock).toContain("pointer-events: none");
    expect(flameBlock).toContain(`width: ${DOCK_FLAME_SIZE}px`);
    expect(flameBlock).toContain(`height: ${DOCK_FLAME_SIZE}px`);
    expect(flameBlock).toContain("var(--use-first)");
    // No animation or transition of its own: it fades with the strip.
    expect(flameBlock).not.toContain("animation");
    expect(flameBlock).not.toContain("transition");
    // The shared flame component is resized inside the dock slot only.
    const inner = css.match(/\.fq-dock-flame \.fq-use-first-flame \{[^}]*\}/)?.[0] ?? "";
    expect(inner).toContain(`width: ${DOCK_FLAME_SIZE}px`);
    expect(inner).toContain(`height: ${DOCK_FLAME_SIZE}px`);
  });

  it("shows no readouts, marks, or labels in the resting surface", () => {
    // The strip's only children are its own meter and separator classes;
    // nothing that could paint a percentage, a provider mark, or text.
    expect(css).toContain(".fq-dock-meter");
    expect(css).toContain(".fq-dock-sep");
    expect(css).not.toMatch(/\.fq-dock-strip[^{]*\.fq-percent/);
    expect(css).not.toMatch(/\.fq-dock-strip[^{]*\.fq-mark/);
    expect(css).not.toMatch(/\.fq-dock-strip[^{]*\.fq-readout/);
  });

  it("paints the wallet status dot with the revealed bar's own health colors", () => {
    // The dot is a state signal only: it mirrors the revealed wallet slot's
    // dot colors exactly, so the two read as one element across the reveal.
    const dotBlock = css.match(/\.fq-dock-wallet-dot \{[^}]*\}/)?.[0] ?? "";
    expect(dotBlock).toContain("position: absolute");
    expect(dotBlock).toContain("border-radius: 99px");
    expect(dotBlock).toContain("background: var(--green)");
    // The same four health colors the revealed wallet slot uses.
    const revealed = [
      ["stale", "var(--amber)"],
      ["cooldown", "var(--amber)"],
      ["error", "var(--red)"],
      ["unavailable", "var(--text-faint)"],
    ] as const;
    for (const [state, color] of revealed) {
      const block =
        css.match(
          new RegExp(`\\.fq-dock-wallet-dot\\[data-state="${state}"\\][^}]*\\}`),
        )?.[0] ?? "";
      expect(block).toContain(color);
    }
    // A wallet is an absolute balance, not a quota: the dot never carries a
    // meter fill, a percentage, or a quota color.
    expect(dotBlock).not.toContain("fq-meter-fill");
    expect(dotBlock).not.toContain("--fq-quota");
  });

  it("hides the pill while resting and reveals it with content motion only", () => {
    const resting = css.match(
      /\.fq-root\[data-dock-state="resting"\] \.fq-shell \{[^}]*\}/,
    )?.[0];
    expect(resting).toContain("visibility: hidden");

    const reveal = css.match(/@keyframes fq-dock-in \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(reveal).toContain("translateY(-3px)");
    const revealRule = css.match(
      /\.fq-root\[data-dock-state="revealing"\] \.fq-shell \{[^}]*\}/,
    )?.[0];
    expect(revealRule).toContain("animation: fq-dock-in 220ms ease-out");
    const exitRule = css.match(/\.fq-dock-strip\.is-exiting \{[^}]*\}/)?.[0];
    expect(exitRule).toContain("animation: fq-dock-out 180ms ease forwards");
    expect(exitRule).toContain("pointer-events: none");
  });

  it("drops all dock motion under prefers-reduced-motion", () => {
    const block = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\n\}/,
    )?.[0];
    expect(block).not.toBeNull();
    expect(block).toContain(".fq-dock-meter");
    expect(block).toContain(".fq-dock-strip.is-exiting");
    expect(block).toContain('.fq-root[data-dock-state="revealing"] .fq-shell');
  });
});

describe("wide Antigravity detail card guards", () => {
  it("keeps every card at the shared width except Antigravity's", () => {
    const popoverBlock = css.match(/\.fq-popover \{[^}]*\}/)?.[0] ?? "";
    expect(popoverBlock).toContain(`width: min(${DETAIL_CARD_WIDTH}px, 100%)`);
    const wideBlock = css.match(/\.fq-popover\.is-wide \{[^}]*\}/)?.[0] ?? "";
    expect(wideBlock).toContain(
      `width: min(${ANTIGRAVITY_DETAIL_CARD_WIDTH}px, 100%)`,
    );
    // The TS constants the alignment clamp uses are the CSS widths.
    expect(DETAIL_CARD_WIDTH).toBe(300);
    expect(ANTIGRAVITY_DETAIL_CARD_WIDTH).toBe(344);
  });

  it("keeps the wide card's quota rows on one line, with wrapping as the narrow fallback", () => {
    const nowrap = css.match(
      /\.fq-popover\.is-wide \.fq-window-line \{[^}]*\}/,
    )?.[0];
    expect(nowrap).toContain("white-space: nowrap");
    // When the window is narrower than the card, min(…, 100%) has shrunk it
    // and the rows wrap normally again — never an overflow.
    const fallback = css.match(
      /@container \(max-width: [\d.]+px\) \{\s*\.fq-popover\.is-wide \.fq-window-line \{[^}]*\}/,
    )?.[0];
    expect(fallback).toBeDefined();
    expect(fallback).toContain("white-space: normal");
    // No provider-id attribute selectors on the floating surface (the mark
    // tone guard below forbids them); the wide card is a class.
    expect(css).not.toContain('[data-provider="antigravity"]');
  });
});

describe("API wallet slot guards", () => {
  it("pins the compact slot to its 44px geometry and status-only content", () => {
    const block = css.match(/\.fq-wallet \{[^}]*\}/)?.[0] ?? "";
    expect(block).toContain("flex: 0 0 44px");
    expect(block).toContain("place-items: center");
    // The slot carries a mark and a dot; no money text is rendered into it.
    expect(css).toContain(".fq-wallet-dot");
    expect(css).toContain(".fq-wallet-mark");
  });

  it("stops the wallet pulse under prefers-reduced-motion", () => {
    const block = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\n\}/,
    )?.[0];
    expect(block).toContain(".fq-wallet.is-refreshing .fq-wallet-dot");
  });
});

describe("Mistral budget row layout guards", () => {
  it("spans both Mistral meter bars across the full row width", () => {
    // The row is a two-column grid: the label on the left, the state on
    // the right. A meter that does not span both columns is squeezed into
    // the label column and reads as a narrow bar instead of a full-width
    // meter.
    const row = css.match(/\.fq-mistral-row \{[^}]*\}/)?.[0] ?? "";
    expect(row).toContain("grid-template-columns");

    // One rule covers both budget rows: every meter inside a Mistral row
    // spans the whole row.
    const meter = css.match(/\.fq-mistral-row \.fq-meter \{[^}]*\}/)?.[0] ?? "";
    expect(meter).toContain("grid-column: 1 / -1");
  });
});
