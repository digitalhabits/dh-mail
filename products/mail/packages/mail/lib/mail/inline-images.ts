/**
 * A picture written into the message, rather than hung off the end of it.
 *
 * The composer holds one as a `data:` URI, which is the only thing an editor
 * can show without a server. That is not what goes out: Gmail's web client
 * and Outlook both refuse to draw a `data:` image, so a message sent that way
 * arrives with a hole where the picture was — and the sender, reading their
 * own copy in this app, sees it perfectly.
 *
 * So on the way out each one becomes a real part of the message with a
 * Content-ID, and the `src` becomes `cid:` that id. That is what every mail
 * client has understood for thirty years.
 *
 * No React and no DOM in here, so a test can read it.
 */

/** One picture lifted out of the body, ready to be sent as its own part. */
export type InlineImage = {
  /** The `cid:` this image is referenced by, without the scheme. */
  contentId: string;
  filename: string;
  mimeType: string;
  /** Standard base64, no data: prefix and no whitespace. */
  contentBase64: string;
};

/**
 * `data:` sources in an `img` tag, and nothing else.
 *
 * Deliberately not a parser: this runs on a string the composer just made,
 * where every such image is one this app put there. A `data:` URI in an
 * attribute the sender typed is not something to go looking for.
 *
 * Either kind of quote, and parameters before `;base64`: a forwarded
 * message's markup is not all written by this app.
 */
const DATA_IMG_SRC =
  /(<img\b[^>]*?\bsrc\s*=\s*)(["'])data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9_-]+=[^;,"']*)*;base64,([^"']+)\2/gi;

const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/heic": "heic",
};

/**
 * Every `data:` picture out of the body, replaced by a `cid:` reference.
 *
 * The id is built from the message's own domain-less token and the position,
 * so two pictures in one message never collide and nothing about the sender
 * travels in it.
 *
 * Returns the rewritten HTML and the pictures. A body with no `data:` image
 * comes back as it went in, and with no pictures — the common case, and it
 * must cost nothing.
 */
export function extractInlineImages(html: string): {
  html: string;
  images: InlineImage[];
} {
  if (!html.includes("data:image/")) return { html, images: [] };

  const images: InlineImage[] = [];
  const stamp = Math.random().toString(36).slice(2, 10);
  const out = html.replace(
    DATA_IMG_SRC,
    (whole, before: string, _quote: string, mimeType: string, base64: string) => {
      const clean = base64.replace(/\s+/g, "");
      // A src that decodes to nothing is not a picture. Left as it is, so
      // that whatever it was arrives looking the way the sender saw it.
      if (!clean) return whole;
      const index = images.length + 1;
      const contentId = `dh-inline-${stamp}-${index}`;
      const ext = EXTENSION[mimeType.toLowerCase()] ?? "png";
      images.push({
        contentId,
        filename: `image-${index}.${ext}`,
        mimeType: mimeType.toLowerCase(),
        contentBase64: clean,
      });
      return `${before}"cid:${contentId}"`;
    }
  );
  return { html: out, images };
}

/** The `src` of every picture in a body, "" for a picture without one. */
function pictureSources(html: string): string[] {
  return (html.match(/<img\b[^>]*>/gi) ?? []).map((tag) => {
    const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    return (src?.[1] ?? src?.[2] ?? src?.[3] ?? "").trim();
  });
}

/**
 * The pictures of a body that would not arrive.
 *
 * Asked after the lift, of the mail as it will go. A picture arrives when it
 * is a part of the message (`cid:` and a part with that id), or when it is
 * on a server. A `blob:` or `file:` address, a `cid:` with no part behind it
 * or a `data:` address that the lift did not take is a hole at the other
 * end. `//:0` is what the editor writes for an address it refuses, so the
 * writer never saw a picture there, and it does not count.
 */
export function picturesThatWouldBeLost(html: string, partIds: readonly string[]): string[] {
  return pictureSources(html).filter((src) => {
    if (!src || src === "//:0") return false;
    if (/^(?:https?:)?\/\//i.test(src)) return false;
    const cid = /^cid:(.+)$/i.exec(src)?.[1];
    return !(cid && partIds.includes(cid));
  });
}

/**
 * The pictures a stored message refers to by `cid:`, back as `data:`
 * pictures, for a body that goes into the editor. One with no bytes keeps
 * its `cid:`, and Send then stops at it (`picturesThatWouldBeLost`).
 */
export function putPicturesBack(html: string, inlineImages: Record<string, string> | undefined): string {
  if (!inlineImages || !/cid:/i.test(html)) return html;
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    tag.replace(/(\ssrc\s*=\s*)(["'])cid:([^"']+)\2/i, (whole, before: string, _q: string, cid: string) => {
      let id = cid.trim();
      try {
        id = decodeURIComponent(id);
      } catch {
        // Not encoded: the id is as it is written.
      }
      const data = inlineImages[id] ?? inlineImages[cid.trim()] ?? inlineImages[id.toLowerCase()];
      return data ? `${before}"${data}"` : whole;
    })
  );
}
