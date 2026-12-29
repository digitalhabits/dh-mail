/**
 * The character a numbered entity stands for, or the entity as it was
 * written when there is no such character. `String.fromCodePoint` throws on
 * a number above 0x10FFFF, and a mail can hold any number.
 */
export function entityCharacter(code: number, whole: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

/** Decode HTML entities in text-only contexts (Gmail snippets, stripped HTML). */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return (
    text
      .replace(/&#(\d+);/g, (whole, code) => entityCharacter(Number(code), whole))
      .replace(/&#x([0-9a-f]+);/gi, (whole, code) => entityCharacter(parseInt(code, 16), whole))
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      // Last, so "&amp;#39;" does not double-decode.
      .replace(/&amp;/g, "&")
  );
}
