/**
 * A draft's words as text with marks, for a program that reads and writes
 * drafts (components/mail/agent-requests).
 *
 * A program writes text, and the composer holds HTML. Plain text lost the
 * bold a program asked for, and a program that read a draft as plain text
 * and wrote it back lost the bold the person had made. So the text carries
 * three marks, both ways:
 *
 *   **bold**   *italic*   [words](https://example.org)
 *
 * One line is one paragraph, and an empty line is the gap between two. A
 * picture reads as the line `[picture]`.
 *
 * `mergeMarkedBody` writes new text over a draft. A paragraph whose text
 * did not change keeps the HTML it had, so a colour, a size, a picture or a
 * list that the marks cannot say stays as the person made it.
 *
 * No DOM, no React and no storage here, so a suite and a script can read it.
 */

const VOID = new Set(["br", "img", "hr", "input", "meta", "link", "wbr", "col", "source", "area", "base", "embed"]);

/** What a picture reads as. */
const PICTURE = "[picture]";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The top-level parts of a body: each element, and each run of text between two. */
export function topLevelBlocks(html: string): string[] {
  const blocks: string[] = [];
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g;
  let depth = 0;
  let start = 0;
  let match: RegExpExecArray | null;
  const text = (from: number, to: number) => {
    const between = html.slice(from, to);
    if (between.trim()) blocks.push(between);
  };
  while ((match = tag.exec(html))) {
    const [whole, closing, name, selfClosed] = match;
    const isVoid = VOID.has(name.toLowerCase()) || Boolean(selfClosed);
    if (closing) {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0) {
        blocks.push(html.slice(start, match.index + whole.length));
        start = match.index + whole.length;
      }
      continue;
    }
    if (depth === 0) {
      text(start, match.index);
      start = match.index;
      if (isVoid) {
        blocks.push(whole);
        start = match.index + whole.length;
        continue;
      }
    }
    if (!isVoid) depth += 1;
  }
  // What is left: text after the last element, or an element that never closed.
  text(start, html.length);
  return blocks;
}

/** The words of some inline HTML, with the three marks. */
function inlineMarks(html: string): string {
  const marked = html
    .replace(/<br\s*\/?>/gi, "\n")
    // A picture has no words. It gets a line, so the reader knows it is there
    // and the merge can keep it.
    .replace(/<img\b[^>]*>/gi, PICTURE)
    .replace(/<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi, (_whole, a: string, b: string, inner: string) => {
      const href = decode(a ?? b ?? "").trim();
      const words = inlineMarks(inner).trim();
      if (!href || !/^(https?:|mailto:)/i.test(href)) return words;
      return words === href || `mailto:${words}` === href ? words : `[${words}](${href})`;
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_whole, _name: string, inner: string) => around(inner, "**"))
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_whole, _name: string, inner: string) => around(inner, "*"))
    .replace(/<[^>]+>/g, "");
  return decode(marked);
}

/** A mark sits against the words, with the spaces outside it, or it is not read back as a mark. */
function around(inner: string, mark: string): string {
  const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner) ?? [null, "", inner, ""];
  return words ? `${before}${mark}${words}${mark}${after}` : inner;
}

/** The lines of one top-level block. A list gives a line for each item. */
function blockLines(block: string): string[] {
  const list = /^<(ol|ul)\b/i.exec(block);
  if (list) {
    const items = [...block.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li\s*>/gi)];
    const ordered = list[1].toLowerCase() === "ol";
    let n = 0;
    return items.map(([, attrs, inner]) => {
      // Quill writes every list as <ol> and says on the item which it is.
      const bullet = /data-list\s*=\s*["']?bullet/i.test(attrs) || (!ordered && !/data-list\s*=\s*["']?ordered/i.test(attrs));
      n = bullet ? 0 : n + 1;
      return `${bullet ? "-" : `${n}.`} ${inlineMarks(inner).replace(/\s+/g, " ").trim()}`;
    });
  }
  const inner = /^<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>([\s\S]*)<\/\1\s*>$/.exec(block.trim());
  const words = inlineMarks(inner ? inner[2] : block);
  return words.split("\n").map((line) => line.replace(/[ \t ]+/g, " ").trim());
}

/** A body's HTML as text with marks: one line for each paragraph. */
export function htmlToMarkedText(html: string): string {
  if (!/<[a-zA-Z]/.test(html)) return html.trim();
  return topLevelBlocks(html)
    .flatMap(blockLines)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function lineToHtml(line: string): string {
  // Links first, kept aside, so that a mark inside an address is not read.
  const kept: string[] = [];
  const keep = (html: string) => `\u0000${kept.push(html) - 1}\u0000`;
  let out = escape(line)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_whole, words: string, href: string) =>
      keep(`<a href="${href.replace(/"/g, "&quot;")}">${marksToHtml(words)}</a>`)
    )
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (href) => keep(`<a href="${href.replace(/"/g, "&quot;")}">${href}</a>`));
  out = marksToHtml(out);
  return out.replace(/\u0000(\d+)\u0000/g, (_whole, index: string) => kept[Number(index)]);
}

function marksToHtml(escaped: string): string {
  return escaped
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1<em>$2</em>");
}

/** Text with marks as the composer's HTML: a paragraph for each line. */
export function markedTextToHtml(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n");
  return lines.map((line) => `<p>${lineToHtml(line.trim()) || "<br>"}</p>`).join("");
}

/**
 * New text over a draft's HTML. A block of the old HTML whose lines are in
 * the new text, as they were, is kept as it was. Every other line is a new
 * paragraph.
 */
export function mergeMarkedBody(oldHtml: string, text: string): string {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n").map((line) => line.trim());
  const old = /<[a-zA-Z]/.test(oldHtml)
    ? topLevelBlocks(oldHtml).map((html) => ({ html, lines: blockLines(html), used: false }))
    : [];
  const same = (a: string, b: string) => a.replace(/\s+/g, " ") === b.replace(/\s+/g, " ");
  const out: string[] = [];
  let i = 0;
  // The old blocks are looked for in their order first: two empty lines, or
  // two lines that say the same, would change places if not.
  let after = 0;
  while (i < lines.length) {
    const fits = (b: (typeof old)[number]) =>
      !b.used && b.lines.length > 0 && b.lines.every((line, k) => i + k < lines.length && same(line, lines[i + k]));
    const at = old.findIndex((b, index) => index >= after && fits(b));
    const block = at >= 0 ? old[at] : old.find(fits);
    if (block) {
      if (at >= 0) after = at + 1;
      block.used = true;
      out.push(block.html);
      i += block.lines.length;
      continue;
    }
    out.push(`<p>${lineToHtml(lines[i]) || "<br>"}</p>`);
    i += 1;
  }
  return out.join("");
}
