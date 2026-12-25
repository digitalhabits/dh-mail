/**
 * Words below a file in a mail stand in a part of their own. The reader took
 * the first text and the first HTML, and those words were not shown. The
 * Rust reader has the same cases (mime.rs). Invented mail only.
 */

import { extractBodyHtml, extractBodyText } from "@/lib/gmail/api";

import { check, suite } from "./harness.mjs";

const data = (text) => ({ data: Buffer.from(text, "utf8").toString("base64url") });
const text = (words) => ({ mimeType: "text/plain", filename: "", body: data(words) });
const html = (words) => ({ mimeType: "text/html", filename: "", body: data(words) });
const pdf = { mimeType: "application/pdf", filename: "map.pdf", body: { attachmentId: "a", size: 4 } };
const multi = (kind, ...parts) => ({ mimeType: `multipart/${kind}`, filename: "", body: { size: 0 }, parts });
const read = (payload) => {
  const message = { id: "m1", payload };
  return { text: extractBodyText(message), html: extractBodyHtml(message) };
};

suite(async () => {
  const plain = read(multi("mixed", text("Here is the map."), pdf, text("Come at nine.")));
  check("text, a file, text: both are read", plain.text === "Here is the map.\n\nCome at nine.", plain.text);
  check("and no HTML is made of them", plain.html === "");

  const apple = read(
    multi("alternative", text("Here is the map. Come at nine."),
      multi("mixed", html("<html><body>Here is the map.</body></html>"), pdf, html("<html><head></head><body>Come at nine.</body></html>")))
  );
  check("the HTML below the file is read", apple.html === "<html><body>Here is the map.\n<br>\nCome at nine.</body></html>", apple.html);
  check("the text says it once", apple.text === "Here is the map. Come at nine.", apple.text);

  const pair = read(multi("mixed", text("Hello all"), html("<p>Hello all</p>"), pdf));
  check("a text with its HTML right after it is one, not two", pair.html === "<p>Hello all</p>" && pair.text === "Hello all");

  const footer = read(
    multi("mixed", multi("alternative", text("Hello all"), html("<p>Hello all</p>")),
      { ...multi("x", text("Old words")), mimeType: "message/rfc822" }, text("To leave: <list@haveklub.example>"))
  );
  check("a list's footer is shown, made safe", footer.html === "<p>Hello all</p>\n<br>\n<div>To leave: &lt;list@haveklub.example&gt;</div>", footer.html);
  check("the words of an attached mail are not this mail's", !footer.text.includes("Old words"), footer.text);
});
