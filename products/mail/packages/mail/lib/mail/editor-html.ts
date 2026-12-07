/**
 * Message markup on its way into the writing box.
 *
 * The box stands in the app's own document, and it is given the markup of a
 * received message in three places: a queued message taken back, a draft
 * imported from the provider, and a new mail written from an older one.
 *
 * Quill drops what can run. Measured in
 * `apps/mail/tests/mounted-editor-keeps`: a style block, an SVG and an
 * event handler all go, and the words of the style block are not read as
 * writing. One thing comes through, on every path and on a paste: a
 * picture.
 *
 * A picture on a sender's server is a fetch from our own page the moment
 * the box opens. It tells the sender that the mail was opened, it goes
 * around the reader's "Load images by default" setting, and the reading
 * frame exists so that no such fetch is ever made from this document.
 *
 * So a picture that would go to a host goes. A picture the message carries
 * itself stays, because it asks nobody anything.
 *
 * This works on the text rather than through a parse. The markup is about
 * to be parsed by the editor, and a parse and a write-out of our own is one
 * more round for a mutation to ride — the same reason the preview is shown
 * in a frame. The shape is the one `sizeInlineImages` uses on the way out.
 *
 * The cost of that is a tag which holds a raw `>` inside an attribute, which
 * this reads as the end of the tag. Nothing reaching here holds one: every
 * path either goes through `sanitizeEmailHtml`, which writes the markup out
 * of a DOM, or comes from a provider, which does the same. A picture on a
 * relative address is left alone, because it names our own page and not a
 * host.
 */

/**
 * A `src` that names a host: `https://`, `http://`, or `//` for whichever
 * scheme the page is on. The space in front keeps it off `data-src`.
 */
const REMOTE_IMAGE_SRC = /\ssrc\s*=\s*["']?\s*(?:https?:)?\/\//i;

/**
 * Is there a picture here at all?
 *
 * Case-insensitive, like the two patterns it stands in front of. Written as
 * a plain `includes` it answered no to `<IMG SRC=…>` and handed the markup
 * back whole. Two of the three callers take HTML from a provider, which no
 * DOM of ours has written out, so the capitals are theirs to choose.
 */
const HAS_IMAGE = /<img\b/i;

/** Take out every picture that would be fetched from a host. */
export function dropRemoteImagesForEditing(html: string): string {
  if (!html || !HAS_IMAGE.test(html)) return html;
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    REMOTE_IMAGE_SRC.test(tag) ? "" : tag
  );
}

/**
 * Our own message's body wrapper style, taken off for editing.
 *
 * A sent or scheduled message is wrapped in `<div style="font-family:…;font-size:12pt;line-height:1.6;color:#222">`
 * (and `sanitizeEmailHtml` rewrites the size to `14px` for Edit as new).
 * Leaving those wrapper styles on the `<div>` causes Quill to stamp inline
 * `font-family` and `font-size` onto every text run when the draft opens.
 * New text typed afterward has no inline style, so the two look identical at
 * 12pt in the composer and then split into different sizes when the bubble
 * viewer normalizes only the outer wrapper to 14px.
 */
const OWN_WRAPPER_LINE_HEIGHT = /(?:^|;)\s*line-height\s*:\s*1\.6\s*(?:;|$)/i;
const OWN_WRAPPER_COLOR =
  /(?:^|;)\s*color\s*:\s*(?:#222|rgb\(\s*34\s*,\s*34\s*,\s*34\s*\))\s*(?:;|$)/i;
const OWN_WRAPPER_FONT_SIZE =
  /(?:^|;)\s*font-size\s*:\s*[\d.]+\s*(?:pt|px)\s*(?:;|$)/i;
const OWN_WRAPPER_RULE = /^\s*(?:font-family|font-size|line-height|color)\s*:/i;

export function dropOwnWrapperForEditing(html: string): string {
  if (!html || !html.includes("style=")) return html;
  return html.replace(
    /<div\b([^>]*?)\s+style="([^"]*)"([^>]*)>/gi,
    (whole, before: string, style: string, after: string) => {
      if (
        !OWN_WRAPPER_LINE_HEIGHT.test(style) ||
        !OWN_WRAPPER_COLOR.test(style) ||
        !OWN_WRAPPER_FONT_SIZE.test(style)
      ) {
        return whole;
      }
      const kept = style
        .split(";")
        .map((rule) => rule.trim())
        .filter((rule) => rule && !OWN_WRAPPER_RULE.test(rule))
        .join(";");
      return kept ? `<div${before} style="${kept}"${after}>` : `<div${before}${after}>`;
    }
  );
}

/**
 * Our own message's ink and wrapper style, taken off for editing.
 *
 * A message is sent wrapped in the writer's font with dark grey words
 * (#222, text-style.ts) and a lighter signature (#444, signature-html.ts),
 * so other mail programs show it as it was written. Put back in the
 * composer, those fixed colours stay dark on the dark composer and cannot
 * be read, and the wrapper's font-size would be stamped inline by Quill.
 * Only our wrapper and these two colours are taken off, so a colour or size
 * the writer chose stays.
 */
export function dropOwnInkForEditing(html: string): string {
  if (!html) return html;
  return dropOwnWrapperForEditing(html).replace(
    /\bstyle="([^"]*)"/gi,
    (whole, style: string) => {
      const kept = style
        .split(";")
        .filter((rule) => !/^\s*color\s*:\s*#(?:222|444)\s*$/i.test(rule))
        .join(";");
      return kept === style ? whole : `style="${kept}"`;
    }
  );
}
