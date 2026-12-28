/**
 * The styles that a sender puts in the `<head>` of a message.
 *
 * Mail shows only the body of a message. So a style block in the head was
 * lost, and a button styled from there showed as a link. This module takes
 * the useful rules out of those blocks. Only the reading frame uses them: a
 * reply, a forward or a print does not carry a sender's stylesheet.
 *
 * What does not come through, and why:
 *
 * - Rules for the page itself (`html`, `body`, `:root`). The frame sets the
 *   margins, the height and the ground, and measures itself by them.
 * - Rules for `prefers-color-scheme`. Mail turns the colours for dark mode
 *   itself (frame-script/dark.ts), and it stops when a message says that it
 *   has dark styles of its own. Few senders style everything for dark.
 * - `@import`, `@font-face` and each at-rule but `@media` and `@supports`.
 *   The frame's CSP refuses the files anyway.
 * - A block that Outlook or Word wrote (`MsoNormal`). A person wrote that
 *   message. It shows in Mail's own text, as the replies to it do.
 *
 * Links are spans when the frame draws them (soften-anchors.ts), so a rule
 * for `a` is written for that span, with the same specificity as before.
 *
 * No React and no DOM in here, so a test can read it.
 */

import { MAIL_HREF_ATTR, cssSetsColour } from "@/lib/mail/soften-anchors";

export type HeadStyles = {
  /** The rules, ready for a style block. Empty when there are none. */
  css: string;
  /** Selectors of the rules that give a colour: a link they match is dressed. */
  colourSelectors: string[];
};

const LINK = `span:where([${MAIL_HREF_ATTR}])`;
const NOT_LINK = `span:where(:not([${MAIL_HREF_ATTR}]))`;

/** The end of the block that opens at `open`, past any braces in strings. */
function blockEnd(css: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < css.length; i += 1) {
    const c = css[i];
    if (c === "\\") i += 1;
    else if (quote) quote = c === quote ? "" : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}" && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** One selector, written for the frame. Empty when the rule must not apply. */
function frameSelector(raw: string): string {
  const selector = raw.trim();
  if (!selector || /[{}<;@]/.test(selector)) return "";
  // The page itself: "body", "html body", ":root". Not "body .button".
  const subject = selector.split(/[\s>+~]+/).pop() ?? "";
  if (/^(?:html|body|:root)/i.test(subject)) return "";
  if (selector.startsWith("*")) return `body ${selector}`;
  return selector
    .replace(/(^|[\s>+~(])span(?![\w-])/gi, `$1${NOT_LINK}`)
    .replace(/(^|[\s>+~(])a(?![\w-])/gi, `$1${LINK}`)
    .replace(/\[\s*href/gi, `[${MAIL_HREF_ATTR}`)
    .replace(/:link(?![\w-])/gi, "");
}

function frameRules(css: string, inMedia: boolean, colourSelectors: string[]): string {
  let out = "";
  let at = 0;
  while (at < css.length) {
    const open = css.indexOf("{", at);
    if (open < 0) break;
    // A statement such as @import ends at its semicolon, before the block.
    const prelude = css.slice(at, open).split(";").pop()?.trim() ?? "";
    const end = blockEnd(css, open);
    if (end < 0) break;
    const inner = css.slice(open + 1, end);
    at = end + 1;
    if (prelude.startsWith("@")) {
      if (!/^@(?:media|supports)\b/i.test(prelude) || /prefers-color-scheme/i.test(prelude)) continue;
      const rules = frameRules(inner, true, colourSelectors);
      if (rules) out += `${prelude}{${rules}}\n`;
      continue;
    }
    if (inner.includes("{")) continue;
    // A comma inside brackets, as in :is(a, b), does not end a selector.
    const selectors = prelude.split(/,(?![^(]*\))/).map(frameSelector).filter(Boolean);
    if (!selectors.length) continue;
    out += `${selectors.join(",")}{${inner.trim()}}\n`;
    // A rule for a narrow screen or for the pointer does not always hold.
    if (!inMedia && cssSetsColour(inner)) {
      colourSelectors.push(...selectors.filter((s) => !/:(?:hover|active|focus|visited|:)/i.test(s)));
    }
  }
  return out;
}

/** The rules of these style blocks that the reading frame can use. */
export function headStylesForFrame(blocks: string[]): HeadStyles {
  const colourSelectors: string[] = [];
  let css = "";
  for (const block of blocks) {
    if (/\bMsoNormal\b/i.test(block)) continue;
    const text = block.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ").replace(/<!--|-->/g, " ");
    css += frameRules(text, false, colourSelectors);
  }
  // In a style block, only "</style" ends the text. Nothing here needs "<".
  if (css.includes("<")) return { css: "", colourSelectors: [] };
  return { css, colourSelectors };
}
