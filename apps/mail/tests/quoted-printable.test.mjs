/**
 * RFC 2045 quoted-printable encoding (lib/mail/quoted-printable.ts).
 *
 * Outgoing text and HTML parts use quoted-printable instead of base64 so
 * corporate spam filters do not penalize base64-encoded prose. Every example
 * here is invented.
 */

import { encodeQuotedPrintable } from "@/lib/mail/quoted-printable";

import { check, suite } from "./harness.mjs";
import { decodeQuotedPrintable } from "./mime-decode.mjs";

const maxLineLength = (encoded) =>
  Math.max(0, ...encoded.split("\r\n").map((line) => line.length));

suite(async () => {
  const plain = "Hello Alma, Thursday at 10:00 works.";
  check("plain ASCII prose stays readable without escapes", encodeQuotedPrintable(plain) === plain, encodeQuotedPrintable(plain));

  const eq = "width=100% and a=b";
  check("equals signs are encoded as =3D", encodeQuotedPrintable(eq) === "width=3D100% and a=3Db", encodeQuotedPrintable(eq));
  check("and decode back identically", decodeQuotedPrintable(encodeQuotedPrintable(eq)) === eq);

  const unicode = "Kære Søren — bådene på Øresund ⛵";
  const unicodeQp = encodeQuotedPrintable(unicode);
  check("non-ASCII UTF-8 encodes as uppercase hex", unicodeQp.includes("K=C3=A6re S=C3=B8ren =E2=80=94"), unicodeQp);
  check("and round-trips back to the original UTF-8 text", decodeQuotedPrintable(unicodeQp) === unicode, decodeQuotedPrintable(unicodeQp));

  const trailing = "line with space \nline with tab\t\nkeep middle  spaces";
  const trailingQp = encodeQuotedPrintable(trailing);
  check(
    "trailing space and tab are encoded while interior spaces stay literal",
    trailingQp === "line with space=20\r\nline with tab=09\r\nkeep middle  spaces",
    JSON.stringify(trailingQp)
  );
  check("trailing whitespace round-trips after CRLF normalization", decodeQuotedPrintable(trailingQp) === trailing.replace(/\n/g, "\r\n"));

  const dotted = ".First line\nSecond line\n.Third";
  const dottedQp = encodeQuotedPrintable(dotted);
  check(
    "a leading dot on any line is encoded as =2E",
    dottedQp === "=2EFirst line\r\nSecond line\r\n=2EThird",
    JSON.stringify(dottedQp)
  );
  check("and decodes back with its dots intact", decodeQuotedPrintable(dottedQp) === dotted.replace(/\n/g, "\r\n"));

  // Exact 76-character boundary checks for ASCII and multi-byte tokens.
  const exact76 = "a".repeat(76);
  check("a 76-char ASCII line needs no soft break", encodeQuotedPrintable(exact76) === exact76);

  const exact77 = "a".repeat(77);
  const exact77Qp = encodeQuotedPrintable(exact77);
  check("a 77-char ASCII line soft-wraps within 76 chars", maxLineLength(exact77Qp) <= 76 && exact77Qp.includes("=\r\n"), JSON.stringify(exact77Qp));
  check("and decodes back to 77 characters", decodeQuotedPrintable(exact77Qp) === exact77);

  for (const prefixLen of [71, 72, 73, 74, 75, 76]) {
    const sample = `${"x".repeat(prefixLen)}æ.tail`;
    const qp = encodeQuotedPrintable(sample);
    const lines = qp.split("\r\n");
    check(
      `boundary prefix ${prefixLen}: every line is <= 76 chars and no hex triple splits`,
      lines.every((l) => l.length <= 76 && !/=[0-9A-F]?$/.test(l.replace(/=$/, ""))),
      JSON.stringify(lines)
    );
    check(
      `boundary prefix ${prefixLen}: round-trips identically`,
      decodeQuotedPrintable(qp) === sample,
      decodeQuotedPrintable(qp)
    );
  }

  // A dot that lands on column 0 after a soft line break must also be escaped.
  const dotAfterWrap = `${"a".repeat(75)}.end`;
  const dotAfterWrapQp = encodeQuotedPrintable(dotAfterWrap);
  check(
    "a dot pushed onto a new line by soft-wrap is encoded as =2E",
    dotAfterWrapQp.split("\r\n").every((line) => !line.startsWith(".")),
    JSON.stringify(dotAfterWrapQp)
  );
  check("and still decodes back identically", decodeQuotedPrintable(dotAfterWrapQp) === dotAfterWrap);

  const html =
    '<div style="font-family:Aptos,Calibri,sans-serif;font-size:12pt;line-height:1.5;color:#111">' +
    '<p>Thursday at 10:00 works — see <a href="https://vaerksted.example/notes/spring-schedule?team=boats&room=2">the notes</a>.</p>' +
    "</div>";
  const htmlQp = encodeQuotedPrintable(html);
  check("HTML wraps cleanly at <= 76 chars per line", maxLineLength(htmlQp) <= 76, String(maxLineLength(htmlQp)));
  check("HTML decodes back bit-for-bit identical", decodeQuotedPrintable(htmlQp) === html);
});
