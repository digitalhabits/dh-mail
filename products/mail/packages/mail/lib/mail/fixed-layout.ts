/** Narrower than this, a mail is a letter, whatever else it holds. */
const FIXED_LAYOUT_MIN_PX = 320;

/**
 * A mail laid out at a fixed width: a newsletter's table, GitHub's 600px
 * column. It cannot get narrower than nearly all of its own width, even
 * with every word allowed to break. A letter typed in Outlook or Apple Mail
 * can, down to about one word, however wide it was sent.
 *
 * `natural` and `narrowest` are the frame's own measures (frame-script/size).
 * Only such a mail stands in the middle of a wide card (mail.css). A short
 * letter centred there read as oddly indented (Ulrik, 2026-12-01).
 */
export function isFixedLayout(natural: number, narrowest: number): boolean {
  return narrowest >= FIXED_LAYOUT_MIN_PX && narrowest >= natural * 0.9;
}

/**
 * A width the frame measured, or the one before it when the two are a pixel
 * apart.
 *
 * The frame measures a mail at the zoom the page gave it, and scales the
 * answer back to zoom 1 (frame-script/size.ts). The engine rounds widths to
 * whole pixels at the zoom shown, so the same mail can measure 640 at one
 * zoom and 641 at another. The page makes the zoom of a fixed mail from that
 * width. So one pixel more gave a smaller zoom, the frame measured again at
 * that zoom and said one pixel less, and the zoom went back. The card then
 * moved left and right by a pixel on every frame, without end (an airline
 * ticket, 2026-12-10).
 *
 * A pixel is inside what the measure can tell apart, so it is not news. The
 * width before stays, and the zoom with it.
 */
export function settledWidth(before: number | undefined, measured: number): number {
  if (before == null || !(before > 0) || !(measured > 0)) return measured;
  return Math.abs(measured - before) <= 1 ? before : measured;
}
