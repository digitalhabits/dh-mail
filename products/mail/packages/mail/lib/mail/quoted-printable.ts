/**
 * RFC 2045 quoted-printable encoding for outgoing text and HTML MIME parts.
 *
 * Text parts encoded as base64 raise spam scores on corporate mail filters
 * (such as Microsoft Defender and Trend Micro). Quoted-printable keeps plain
 * ASCII readable on the wire, encodes non-ASCII UTF-8 bytes as uppercase hex,
 * and soft-wraps every line to 76 characters or fewer.
 *
 * No DOM and no provider here, so tests can import it directly.
 */

const MAX_LINE_LENGTH = 76;
const HEX = "0123456789ABCDEF";
const utf8 = new TextEncoder();

function hexByte(byte: number): string {
  return `=${HEX[(byte >> 4) & 0x0f]}${HEX[byte & 0x0f]}`;
}

/**
 * Encode a UTF-8 string as RFC 2045 quoted-printable with CRLF line breaks.
 *
 * Every output line has at most 76 characters. Trailing spaces and tabs are
 * encoded so mail relays do not strip them. A leading dot on any line is
 * encoded as `=2E` so SMTP dot-stuffing cannot alter it.
 */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
  const encodedLines = new Array<string>(lines.length);

  for (let l = 0; l < lines.length; l += 1) {
    const bytes = utf8.encode(lines[l]);
    let out = "";
    let col = 0;

    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i];
      const isLast = i === bytes.length - 1;
      const isSpaceOrTab = b === 0x20 || b === 0x09;
      const isSafePrintable = b >= 0x21 && b <= 0x7e && b !== 0x3d;

      let literal = (isSafePrintable && !(b === 0x2e && col === 0)) || (isSpaceOrTab && !isLast);
      let token = literal ? String.fromCharCode(b) : hexByte(b);

      // Reserve one column for a soft line break (`=`) when more bytes follow.
      const limit = isLast ? MAX_LINE_LENGTH : MAX_LINE_LENGTH - 1;
      if (col + token.length > limit) {
        out += "=\r\n";
        col = 0;
        if (b === 0x2e) {
          literal = false;
          token = "=2E";
        }
      }

      out += token;
      col += token.length;
    }

    encodedLines[l] = out;
  }

  return encodedLines.join("\r\n");
}
