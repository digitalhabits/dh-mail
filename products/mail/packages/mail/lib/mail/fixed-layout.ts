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
