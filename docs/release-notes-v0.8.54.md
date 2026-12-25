# LimitScope v0.8.54 — Release Notes

The resting dock now shows which subscription to use first, and Antigravity's detail card keeps every quota row on one line.

## Changes

- **Use-first flame on the resting dock**: when the bar is docked to the top edge and resting (the thin 16px meter strip), the "use first" winner now carries the same small violet flame (#A78BFA) the revealed bar shows next to its percentage. The 10px flame sits in the empty space just left of the winner's meter, vertically centred on it. Meters, separators, the wallet dot, and the strip's height are unchanged, and the flame never overlaps a separator or a neighbouring meter at any provider count, with or without a wallet. The winner's meter also gains ", use first" in its spoken label; the flame itself is decorative. It fades out with the strip when the bar reveals, with no animation of its own.
- **Antigravity detail card keeps each quota row on one line**: Antigravity's card (Gemini Weekly, Gemini, Claude Weekly, Claude) is now about 344px wide instead of 300px, just enough for the longest realistic value ("100% remaining · resets in 23h 59m") in Segoe UI Variable and the fallback font, so each row reads on one line. Every other provider's card stays exactly 300px. The card's horizontal clamping uses its real width, so it never leaves the window at the right edge; when the window itself is narrower than the card, the card shrinks to the window and the rows wrap normally again. Hovering between a 300px card and the wide Antigravity card keeps the card on screen with no clipping.

## Compatibility

No settings, stored data, or updater behaviour change. Updating from v0.8.53 keeps every preference and history entry. The use-first rule and its sticky-eligibility memory are unchanged from v0.8.53 — only where the flame is drawn has grown.
