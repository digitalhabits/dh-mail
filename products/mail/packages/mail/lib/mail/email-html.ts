/*
 * A message's HTML, made safe and made small: the sanitizer (an allowlist of
 * elements, attributes and URL schemes, see email-allowlist.ts; blank edges
 * out; bare links made links), and the quoted history cut from a reply.
 *
 * Each works on a string, through a detached document. EmailHtmlView draws
 * the result in its frame. Its header says why the sanitizer is one of three
 * barriers, not the only one.
 */

import { findLinksInText } from "@/lib/linkify-urls";
import { repairLinkControlChars } from "@/lib/email-mime";
import { repairSafeLink, safeLinkTarget } from "@/lib/safe-links";
import {
  classesWithRules,
  cssSetsColour,
  MAIL_HREF_ATTR,
  MAIL_PLAIN_LINK_ATTR,
  softenAnchorsForParse,
} from "@/lib/mail/soften-anchors";
import { applyEmailAllowlist } from "@/lib/mail/email-allowlist";
import { headStylesForFrame } from "@/lib/mail/head-styles";

/**
 * Every way a message can ask for a picture from a server.
 *
 * This only decides whether the reader is offered "Show images". The frame's
 * CSP refuses a remote picture until the reader allows images, so a pattern
 * missed here hides the offer, and loads nothing.
 */
const REMOTE = `["']?\\s*(?:https?:)?//`;
const REMOTE_IMAGE_PATTERNS = [
  // <img src> (and <image src>, which a parser reads as <img>),
  // <input type=image src>, <video poster>
  new RegExp(`<(?:img|image|input|video)\\b[^>]*\\s(?:src|poster)\\s*=\\s*${REMOTE}`, "i"),
  // srcset on <img> or <source>: a remote address anywhere in the list
  new RegExp(`\\ssrcset\\s*=\\s*["']?[^"'>]*?(?:https?:)?//`, "i"),
  // <table background>, <td background>, <body background>
  new RegExp(`<[a-z][^>]*\\sbackground\\s*=\\s*${REMOTE}`, "i"),
  // SVG <image href> and <image xlink:href>, <feImage href>. The sanitizer
  // takes SVG away, but the sender asked for the fetch, so it counts.
  new RegExp(`<(?:image|feimage)\\b[^>]*\\s(?:xlink:)?href\\s*=\\s*${REMOTE}`, "i"),
  // CSS: url(https://…), in a style attribute or a style block
  /url\(\s*["']?\s*(?:https?:)?\/\//i,
  // CSS: image-set("https://…") and @import "https://…"
  /(?:image-set\(|@import)\s*["']\s*(?:https?:)?\/\//i,
];

/** True when the HTML references remote images (worth offering a toggle). */
export function htmlHasRemoteImages(html: string): boolean {
  return REMOTE_IMAGE_PATTERNS.some((pattern) => pattern.test(html));
}

/**
 * Realm-safe Element check. Parent-page `instanceof Element` is false for
 * iframe nodes (separate JS globals). Prefer nodeType — works across realms
 * even when `view` is missing.
 */
export function asElement(node: EventTarget | null): Element | null {
  if (!node || typeof (node as Node).nodeType !== "number") return null;
  if ((node as Node).nodeType !== 1) return null;
  return node as Element;
}

/** Whitespace, including the hard space a mail client leaves behind. */
function isBlankText(value: string): boolean {
  return !value.replace(/[\s\u00a0\u200b\ufeff]+/g, "");
}

/** Elements that show something without holding any text. */
const DRAWS_WITHOUT_TEXT =
  "img,picture,video,iframe,hr,svg,canvas,object,embed,input,button,textarea,select";

/**
 * A style that paints a box of its own: a rule, a band of colour, a height.
 *
 * The tail matters — a divider is nearly always `border-top`, never `border`,
 * and reading only the plain property took those dividers away.
 */
const PAINTS_A_BOX = /(background|border|height|padding)[a-z-]*\s*:/i;

/** True when this element draws something even with nothing inside it. */
function paintsABox(el: Element): boolean {
  if (PAINTS_A_BOX.test(el.getAttribute("style") ?? "")) return true;
  return el.hasAttribute("bgcolor") || el.hasAttribute("background");
}

/**
 * True when taking this node away would change nothing on screen.
 *
 * Anything that paints is kept, even with no text in it: a divider is a
 * border on an empty div, and a band of colour is a background on one.
 */
function drawsNothing(node: Node): boolean {
  if (node.nodeType === node.TEXT_NODE) return isBlankText(node.nodeValue ?? "");
  if (node.nodeType === node.COMMENT_NODE) return true;
  if (node.nodeType !== node.ELEMENT_NODE) return false;
  const el = node as Element;
  if (el.tagName === "BR") return true;
  if (el.matches(DRAWS_WITHOUT_TEXT)) return false;
  if (el.querySelector(DRAWS_WITHOUT_TEXT)) return false;
  if (!isBlankText(el.textContent ?? "")) return false;
  return !paintsABox(el);
}

/** How far down the first/last child chain the edges are followed. */
const TRIM_MAX_DEPTH = 8;

/**
 * Take the spacing off the very top and the very bottom of a message.
 *
 * A paragraph's margin is a line of space. Between two paragraphs that is the
 * sender writing; at the two edges it stands against our own padding, and the
 * message ends in a hole.
 *
 * This is done to the elements and not in the stylesheet on purpose. A rule
 * can only name a fixed number of levels, and the last paragraph of a message
 * is routinely a `p` inside a `td` inside a `table` inside a wrapper — while
 * `body > *:last-child` is the link bridge's own script tag, which is added
 * after this and carries no spacing to take off.
 */
function collapseEdgeSpacing(
  el: Element,
  edge: "margin-top" | "margin-bottom",
  depth = 0
): void {
  const style = el.getAttribute("style") ?? "";
  el.setAttribute("style", `${style};${edge}:0`);
  const next =
    edge === "margin-top" ? el.firstElementChild : el.lastElementChild;
  if (!next || depth >= TRIM_MAX_DEPTH) return;
  collapseEdgeSpacing(next, edge, depth + 1);
}

/**
 * Take the empty rows off the start and the end of a message.
 *
 * A mail client leaves them behind — the blank lines under a signature are
 * the usual ones — and they are inside the sender's own layout, so the frame
 * is measured around them and the bubble ends in a hole. Only the two edges
 * are touched: a blank line between two paragraphs is the sender writing,
 * and it stays.
 *
 * The edges are followed down the first and last child, because a message is
 * nearly always wrapped in a div or a table and the blank rows sit inside it.
 */
function trimLeadingBlanks(el: Element, depth = 0): void {
  let node = el.firstChild;
  while (node && drawsNothing(node)) {
    const next = node.nextSibling;
    node.parentNode?.removeChild(node);
    node = next;
  }
  const first = el.firstElementChild;
  if (!first || depth >= TRIM_MAX_DEPTH) return;
  // Not into something that paints. Its cells can be empty and it still
  // draws — emptying a coloured row is how the colour goes away.
  if (paintsABox(first)) return;
  trimLeadingBlanks(first, depth + 1);
}

function trimTrailingBlanks(el: Element, depth = 0): void {
  let node = el.lastChild;
  while (node && drawsNothing(node)) {
    const previous = node.previousSibling;
    node.parentNode?.removeChild(node);
    node = previous;
  }
  const last = el.lastElementChild;
  if (!last || depth >= TRIM_MAX_DEPTH) return;
  if (paintsABox(last)) return;
  trimTrailingBlanks(last, depth + 1);
}

/**
 * List items with no list round them, put in one.
 *
 * Some senders' HTML closes a list and goes on with bare `<li>`s (Google's
 * verification mail does). A browser draws those as bullets with no indent,
 * hanging in the margin left of the text; Gmail puts them back in a list.
 * Each run of such items, side by side, becomes one `<ul>`.
 */
function wrapOrphanListItems(doc: Document): void {
  for (const li of [...doc.querySelectorAll("li")]) {
    if (!li.isConnected || li.parentElement?.closest("ul, ol, menu")) continue;
    const list = doc.createElement("ul");
    li.before(list);
    let node: ChildNode | null = li;
    while (node) {
      const next: ChildNode | null = node.nextSibling;
      const isItem = node.nodeType === 1 && (node as Element).tagName === "LI";
      const isBlank = node.nodeType === 3 && !(node.textContent ?? "").trim();
      if (!isItem && !isBlank) break;
      list.appendChild(node);
      node = next;
    }
  }
}

/**
 * The content id a `cid:` address names.
 *
 * It is percent-decoded when it can be. An id with a "%" that is not
 * encoding ("image%1@mail.example") makes the decode throw, and this runs
 * while the message is drawn, so that id is used as written.
 */
function contentIdOf(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

/**
 * Mark a link as plain when the rule that styled it did not come with it.
 *
 * `softenAnchorsForParse` reads all the message's `<style>` blocks, but only
 * the body is shown, so a block in `<head>` is lost. A link with a class from
 * that block then has no style from the sender and no mark from us, and shows
 * as ordinary words. Microsoft's "Verify email address" button is one.
 */
function markLinksWithLostStyles(body: HTMLElement, headSelectors: string[]): void {
  const kept = [...body.querySelectorAll("style")]
    .map((style) => `<style>${style.textContent ?? ""}</style>`)
    .join("");
  const styled = classesWithRules(kept);
  const dressed = new Set<Element>();
  for (const selector of headSelectors) {
    try {
      // Written without :where() here: only the frame needs its specificity.
      const plain = selector.replace(/:where\((\[[^\]]*\]|:not\(\[[^\]]*\]\))\)/g, "$1");
      for (const el of body.querySelectorAll(plain)) dressed.add(el);
    } catch {
      // Not a selector this browser knows, so the rule does nothing either.
    }
  }
  for (const el of body.querySelectorAll(`[${MAIL_HREF_ATTR}]`)) {
    if (dressed.has(el)) {
      el.removeAttribute(MAIL_PLAIN_LINK_ATTR);
      continue;
    }
    if (cssSetsColour(el.getAttribute("style") ?? "")) continue;
    const classes = (el.getAttribute("class") ?? "").toLowerCase().split(/\s+/);
    if (!classes.some((name) => styled.has(name))) el.setAttribute(MAIL_PLAIN_LINK_ATTR, "");
  }
}

/**
 * Take off a font or size that came from the writing box's own stylesheet.
 *
 * Mail sent before 2026-12-28 can carry `font-size: var(--mail-text-size,
 * 17px)` on some words (see dropStylesheetFonts in RichTextEditor). There is
 * no such variable in a message, so those words showed bigger than the rest.
 */
function dropEditorFonts(body: HTMLElement): void {
  for (const el of body.querySelectorAll('[style*="--mail-text-"]')) {
    const rules = (el.getAttribute("style") ?? "").split(";");
    const kept = rules.filter((rule) => rule.trim() && !rule.includes("--mail-text-"));
    if (kept.length) el.setAttribute("style", kept.join(";"));
    else el.removeAttribute("style");
  }
}

/** Keep only what is safe and useful from untrusted email HTML. */
export function sanitizeEmailHtml(
  html: string,
  inlineImages?: Record<string, string>,
  options?: {
    /** Keep the sender's styles from `<head>`. Only for the reading frame. */
    headStyles?: boolean;
  }
): string {
  const doc = new DOMParser().parseFromString(
    softenAnchorsForParse(html),
    "text/html"
  );
  const body = doc.body;
  if (!body) return "";
  const head = headStylesForFrame(
    options?.headStyles
      ? [...(doc.head?.querySelectorAll("style") ?? [])].map((style) => style.textContent ?? "")
      : []
  );

  /*
    The allowlist: see email-allowlist.ts. A link is mended before its
    address is checked: a link broken by a second decode
    (repairLinkControlChars), and a Microsoft safe link whose signature is
    broken (repairSafeLink). A whole safe link is kept: see safe-links.ts.
  */
  applyEmailAllowlist(body, (value) =>
    repairSafeLink(repairLinkControlChars(value, true))
  );
  markLinksWithLostStyles(body, head.colourSelectors);

  // And the same links where they are written out as words.
  const words = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = words.nextNode(); node; node = words.nextNode()) {
    const text = node.nodeValue ?? "";
    const mended = repairLinkControlChars(text);
    if (mended !== text) node.nodeValue = mended;
  }

  wrapOrphanListItems(doc);

  showSafeLinkTargets(doc);

  // Legacy demote left href on <span>; normalize to data-dh-href.
  for (const el of doc.querySelectorAll("[href]")) {
    if (el.tagName === "A") continue;
    const href = el.getAttribute("href");
    if (!href) continue;
    if (!el.getAttribute(MAIL_HREF_ATTR)) {
      el.setAttribute(MAIL_HREF_ATTR, href);
    }
    el.removeAttribute("href");
  }

  for (const el of doc.querySelectorAll(`[${MAIL_HREF_ATTR}]`)) {
    if (!el.getAttribute("role")) el.setAttribute("role", "link");
  }

  dropEditorFonts(body);

  // Our own sends are wrapped at 12pt so recipients' clients (Outlook et al.)
  // show them at their default reading size — but in our viewer that renders
  // larger than the 14px iframe default used for unstyled incoming mail.
  // Normalize the wrapper (div) and quoted-history blocks (pre) back to 14px
  // on display so own bubbles match incoming ones. Old app versions already
  // sent a 14px wrapper, which now needs no rewrite.
  //
  // The wrapper now carries the account's own font and size (see
  // bodyWrapperStyle), so it is known by the rest of its style: a size in
  // points, the 1.6 lines and the #222 ink. The font is left as it is.
  for (const el of doc.querySelectorAll('div[style*="pt;line-height:1.6;color:#222"]')) {
    const style = el.getAttribute("style") ?? "";
    const match = /font-size:\s*([\d.]+)pt/i.exec(style);
    el.setAttribute("style", style.replace(/font-size:[\d.]+pt/, "font-size:14px"));
    if (match) {
      const basePx = Number(match[1]) * (4 / 3);
      if (Number.isFinite(basePx) && basePx > 0) {
        normalizeMatchingInlineFontSizes(el, basePx);
      }
    }
  }
  for (const el of doc.querySelectorAll('pre[style*="font-size:12pt"]')) {
    const style = el.getAttribute("style") ?? "";
    if (
      style.includes("font-family:Helvetica,Arial,sans-serif") &&
      style.includes("white-space:pre-wrap")
    ) {
      el.setAttribute("style", style.replace("font-size:12pt", "font-size:14px"));
    }
  }

  // Inline cid: attachments — substitute the data: URI the server resolved
  // from the message, or drop the img when the attachment wasn't available.
  for (const img of doc.querySelectorAll("img")) {
    // `originalsrc` as well as `src`. Outlook keeps the content id there and
    // puts a blob URL of its own in `src` — one that means nothing outside
    // its own web client, and that we would otherwise render as a broken
    // picture rather than the one that came with the message.
    const src = img.getAttribute("src") ?? "";
    const cidMatch =
      /^\s*cid:(.+)$/i.exec(src) ??
      /^\s*cid:(.+)$/i.exec(img.getAttribute("originalsrc") ?? "");
    if (!cidMatch) continue;
    const mapped = inlineImages?.[contentIdOf(cidMatch[1])];
    if (mapped) img.setAttribute("src", mapped);
    else img.remove();
  }

  for (const img of doc.querySelectorAll("img")) dropHeightOnSizedImage(img);

  // Outlook (and most clients) turn bare https://… text into links; do the
  // same so HTML parts that never wrapped the URL in <a> stay clickable.
  linkifyBareLinksInRoot(body, doc);

  for (const a of doc.querySelectorAll("a")) {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noreferrer noopener");
  }

  // Last, so that a picture dropped above for having no attachment behind it
  // leaves a row that goes with it.
  trimLeadingBlanks(body);
  trimTrailingBlanks(body);
  if (body.firstElementChild) {
    collapseEdgeSpacing(body.firstElementChild, "margin-top");
  }
  if (body.lastElementChild) {
    collapseEdgeSpacing(body.lastElementChild, "margin-bottom");
  }

  // The rules are text that holds no "<", so they cannot end their block.
  const styles = head.css ? `<style>${head.css}</style>` : "";
  return styles + body.innerHTML;
}

/**
 * Below this, a picture's size is doing a job other than showing a picture.
 *
 * A one-pixel spacer stretched to hold a table open is the usual one, and its
 * height is the whole point of it. Nothing that small is a photograph.
 */
const SIZED_IMAGE_MIN_WIDTH = 200;

/** A length in plain pixels: `800`, `800px`. Anything else is not one. */
function pixelLength(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/.exec(value);
  return match ? Number(match[1]) : null;
}

/**
 * A picture keeps its shape when the pane makes it narrower.
 *
 * `max-width:100%` shrinks a wide image to fit the pane, but a height the
 * sender wrote does not shrink with it, so the picture is squashed — by a
 * different amount at every pane width, which is why it changes as the window
 * is resized. Dropping the height lets `height:auto` scale it with the width.
 *
 * Only where a real width was declared. A width in per cent counts too: it
 * already scales, and a fixed height beside it distorts in the same way.
 */
function dropHeightOnSizedImage(img: Element): void {
  const styleWidth = (img as HTMLElement).style?.width ?? "";
  const scales = styleWidth.trim().endsWith("%");
  const width =
    pixelLength(img.getAttribute("width")) ?? pixelLength(styleWidth);
  if (!scales && (width == null || width < SIZED_IMAGE_MIN_WIDTH)) return;
  img.removeAttribute("height");
  (img as HTMLElement).style?.removeProperty("height");
  if (!(img as HTMLElement).getAttribute("style")) {
    img.removeAttribute("style");
  }
}

/** True when a text node sits inside an existing link (don't nest links). */
function isInsideAnchor(node: Node): boolean {
  let el = node.parentElement;
  while (el) {
    if (el.tagName === "A" || el.hasAttribute(MAIL_HREF_ATTR)) return true;
    el = el.parentElement;
  }
  return false;
}

/**
 * Wrap bare links in text nodes with <a> elements: http(s) URLs, and email
 * addresses as `mailto:`.
 *
 * Plenty of senders write an address as text — "Dana Fisher
 * <dana@example.ac.uk>" — and every other mail client makes that clickable.
 * The click is answered by the bridge, which hands it to our composer.
 */
function linkifyBareLinksInRoot(root: HTMLElement, doc: Document) {
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    if (!text || isInsideAnchor(node)) continue;
    if (findLinksInText(text).length) targets.push(node as Text);
  }

  for (const textNode of targets) {
    const text = textNode.textContent ?? "";
    const matches = findLinksInText(text);
    if (!matches.length) continue;

    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const { start, end, href } of matches) {
      if (start > last) frag.append(doc.createTextNode(text.slice(last, start)));
      const a = doc.createElement("a");
      a.setAttribute("href", href);
      a.textContent = text.slice(start, end);
      frag.append(a);
      last = end;
    }
    if (last < text.length) frag.append(doc.createTextNode(text.slice(last)));
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}

/**
 * Elements that mark where a mail client appended the quoted history of
 * earlier messages. First match in document order wins.
 */
const QUOTE_CONTAINER_SELECTORS = [
  "#divRplyFwdMsg", // Outlook reply/forward header
  "#mail-editor-reference-message-container",
  ".gmail_quote_container",
  "div.gmail_quote",
  'blockquote[type="cite"]', // Apple Mail
  ".moz-cite-prefix", // Thunderbird
  ".yahoo_quoted",
];

const FROM_LABEL_RE = /^\s*(From|Fra|Från|Von|Van|De|Da|Od)\s*:/i;
const SUBJECT_LABEL_RE =
  /(?:^|[\s\n])(Subject|Emne|Ämne|Betreff|Onderwerp|Objet|Asunto|Assunto|Oggetto|Temat)\s*:/i;
const DIVIDER_TEXT_RE =
  /^-{2,}\s*(Original Message|Forwarded message|Oprindelig meddelelse|Videresendt meddelelse|Oryginalna wiadomość|Wiadomość przekazana dalej|Przekazana wiadomość)\s*-{2,}/i;
/** The line a forward starts with, in the clients and languages we meet. */
export const FORWARD_LINE_RE =
  /^(-{2,}\s*(Forwarded message|Videresendt meddelelse|Weitergeleitete Nachricht|Message transféré|Wiadomość przekazana dalej|Przekazana wiadomość)\s*-{2,}|Begin forwarded message:|Start på videresendt besked:)/i;

/**
 * The header of a forward, when the quote that starts at `marker` is one:
 * the innermost element that begins with the forward line (Gmail puts it in
 * `.gmail_attr` inside its quote; this app in a div of its own).
 */
export function forwardHeader(marker: Element): Element | null {
  const all = [marker, ...marker.querySelectorAll("div, p")];
  const hits = all.filter((el) => FORWARD_LINE_RE.test(textWithBreaks(el).trim()));
  return hits.find((el) => !hits.some((other) => other !== el && el.contains(other))) ?? null;
}

/** Attribution line right above a quote ("On 24 Jul 2026 … wrote:"). */
const WROTE_LINE_RE =
  /(wrote|skrev|schrieb|schreef|a écrit|escribió|escreveu|ha scritto|napisał(?:\(a\)|a|o)?)\s*:?\s*$/i;

const BLOCK_BREAK_TAGS = new Set(["P", "DIV", "TR", "LI", "HR"]);

/**
 * The text of an element, with a line break for each <br> and block boundary.
 *
 * textContent joins the lines of a pasted header with nothing between
 * them when the HTML has no space after each <br> or <p>: "Monday<br>Subject:"
 * reads "MondaySubject:", and the label is not found at a word start.
 */
function textWithBreaks(el: Element): string {
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) out += node.nodeValue ?? "";
    else if (node.nodeName === "BR") out += "\n";
    else {
      const isBlock = BLOCK_BREAK_TAGS.has(node.nodeName);
      if (isBlock && out && !out.endsWith("\n")) out += "\n";
      node.childNodes.forEach(walk);
      if (isBlock && out && !out.endsWith("\n")) out += "\n";
    }
  };
  walk(el);
  return out;
}

/** True when a short "From:" line is followed by a "Subject:" header sibling. */
function hasSiblingSubjectHeader(el: Element): boolean {
  let next = el.nextElementSibling;
  for (let steps = 0; next && steps < 4; steps += 1, next = next.nextElementSibling) {
    const t = textWithBreaks(next).trim();
    if (!t) continue;
    if (SUBJECT_LABEL_RE.test(t.slice(0, 400))) return true;
    if (t.length >= 400) return false;
  }
  return false;
}

function isQuotedHeaderBlock(el: Element, text: string): boolean {
  if (DIVIDER_TEXT_RE.test(text)) return true;
  if (!FROM_LABEL_RE.test(text)) return false;
  if (SUBJECT_LABEL_RE.test(text.slice(0, 800))) return true;
  return text.length < 300 && hasSiblingSubjectHeader(el);
}

/**
 * Outlook places an empty `#appendonsend` marker inside newly composed and
 * re-sent messages too, not only replies. Treat it as a quote boundary only
 * when what follows it is actually a separator or quoted header.
 */
function appendOnSendStartsQuote(el: Element): boolean {
  let next = el.nextElementSibling;
  while (next && next.tagName !== "HR" && !(next.textContent ?? "").trim() && !next.querySelector("img")) {
    next = next.nextElementSibling;
  }
  if (!next) return false;
  if (next.tagName === "HR" || next.tagName === "BLOCKQUOTE") return true;
  if (
    next.matches(
      "#divRplyFwdMsg, #mail-editor-reference-message-container, .gmail_quote, .gmail_quote_container, .yahoo_quoted"
    )
  ) {
    return true;
  }
  const text = textWithBreaks(next).trim();
  return Boolean(text && (isQuotedHeaderBlock(next, text) || WROTE_LINE_RE.test(text)));
}

/**
 * Where the quoted history starts. With `after`, the first start that comes
 * after that element and is not around it: the history inside a forward,
 * past its header.
 */
export function findQuoteStart(doc: Document, after?: Element | null): Element | null {
  const candidates: Element[] = [];
  const counts = (el: Element) =>
    !after ||
    (el !== after &&
      !el.contains(after) &&
      !after.contains(el) &&
      Boolean(after.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
  for (const selector of QUOTE_CONTAINER_SELECTORS) {
    const el = [...doc.querySelectorAll(selector)].find(counts);
    if (el) candidates.push(el);
  }
  const appendOnSend = [...doc.querySelectorAll("#appendonsend")].find(
    (el) => counts(el) && appendOnSendStartsQuote(el)
  );
  if (appendOnSend) candidates.push(appendOnSend);

  // Header block a client pasted as plain markup: an element whose text
  // starts with "From:" (any common language) and lists a Subject soon after,
  // or an explicit "-----Original Message-----" divider.
  for (const el of doc.body?.querySelectorAll("div, p") ?? []) {
    if (!counts(el)) continue;
    const text = textWithBreaks(el).trim();
    if (!text) continue;
    if (isQuotedHeaderBlock(el, text)) {
      candidates.push(el);
      break; // document order: the first hit is the outermost/earliest
    }
  }

  // "On … wrote:" attribution followed by a blockquote — our own replies
  // and clients that don't wrap the quote in gmail_quote. Always consider
  // these: a nested .gmail_quote inside the quoted history would otherwise
  // win and leave our outer quote visible.
  for (const quote of doc.body?.querySelectorAll("blockquote") ?? []) {
    if (!counts(quote)) continue;
    const prev = quote.previousElementSibling;
    if (prev && counts(prev) && WROTE_LINE_RE.test((prev.textContent ?? "").trim())) {
      candidates.push(prev);
      break;
    }
    const parent = quote.parentElement;
    if (parent && parent !== doc.body && counts(parent)) {
      const first = (parent.firstElementChild?.textContent ?? "").trim();
      if (WROTE_LINE_RE.test(first)) {
        candidates.push(parent);
        break;
      }
    }
  }

  if (!candidates.length) return null;
  // Earliest in the document = outermost quote boundary.
  candidates.sort((a, b) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  );
  return candidates[0];
}

/**
 * Cut the quoted chain of earlier messages off an HTML reply (the rich-view
 * sibling of stripQuotedReplies). Returns the original when nothing would be
 * left, so a pure forward never renders as an empty bubble.
 */
export function stripQuotedHtml(
  html: string,
  options?: {
    /**
     * A forward's message is the forwarded mail: keep it, and cut at the
     * history inside it instead. Cut at the forward, a forward with nothing
     * written above it showed the signature and nothing else. For reading;
     * a reply or a draft cuts at the forward as before.
     */
    keepForwarded?: boolean;
  }
): {
  html: string;
  hadQuote: boolean;
} {
  if (typeof window === "undefined") return { html, hadQuote: false };

  const doc = new DOMParser().parseFromString(html, "text/html");
  let marker = findQuoteStart(doc);
  if (!marker || !doc.body) return { html, hadQuote: false };
  if (options?.keepForwarded) {
    const header = forwardHeader(marker);
    if (header) {
      marker = findQuoteStart(doc, header);
      if (!marker) return { html, hadQuote: false };
    }
  }

  // Drop everything from the marker to the end of the document.
  let node: Node | null = marker;
  while (node && node !== doc.body) {
    while (node.nextSibling) node.nextSibling.remove();
    node = node.parentNode;
  }
  marker.remove();

  // Tidy what's now the tail: separator rules, empty blocks, and the
  // "On … wrote:" attribution line that introduced the quote.
  let last = doc.body.lastElementChild;
  while (last) {
    const text = (last.textContent ?? "").trim();
    const isNoise =
      last.tagName === "HR" ||
      (!text && !last.querySelector("img")) ||
      // Short attribution line only — never a wrapper holding the message.
      (text.length < 200 && WROTE_LINE_RE.test(text));
    if (!isNoise) break;
    const prev = last.previousElementSibling;
    last.remove();
    last = prev;
  }

  const remaining = doc.body.innerHTML;
  if (!(doc.body.textContent ?? "").trim() && !doc.body.querySelector("img")) {
    return { html, hadQuote: false };
  }
  return { html: remaining, hadQuote: true };
}

/**
 * A Microsoft safe link says where it really goes when the pointer is on it,
 * as Outlook does. The link itself is not changed (safe-links.ts).
 */
function showSafeLinkTargets(doc: Document): void {
  for (const el of doc.querySelectorAll(`a[href], [${MAIL_HREF_ATTR}]`)) {
    if (el.getAttribute("title")) continue;
    const href = el.getAttribute(MAIL_HREF_ATTR) ?? el.getAttribute("href") ?? "";
    const target = safeLinkTarget(href);
    if (target) el.setAttribute("title", target);
  }
}

/**
 * Normalize inline font sizes inside our own body wrapper when they match the
 * wrapper's own base size.
 *
 * Our bubbles shrink the outer wrapper from e.g. `12pt` (16px) down to `14px`.
 * Any inner span that carried the same `12pt` / `16px` size looked identical
 * to surrounding unstyled text in the composer, and would otherwise pop out
 * larger than the rest of the message in the bubble. Intentional larger or
 * smaller spans, signatures, and quoted replies are left alone.
 */
function normalizeMatchingInlineFontSizes(root: Element, basePx: number): void {
  for (const child of root.querySelectorAll('[style*="font-size"]')) {
    if (child.closest("blockquote, .gmail_quote")) continue;
    const style = child.getAttribute("style") ?? "";
    const rewritten = style.replace(
      /font-size\s*:\s*([\d.]+)\s*(pt|px)\b/gi,
      (whole, rawNum: string, unit: string) => {
        const n = Number(rawNum);
        if (!Number.isFinite(n) || n <= 0) return whole;
        const px = unit.toLowerCase() === "pt" ? n * (4 / 3) : n;
        return Math.abs(px - basePx) <= 0.5 ? "font-size:14px" : whole;
      }
    );
    if (rewritten !== style) child.setAttribute("style", rewritten);
  }
}
