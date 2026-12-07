/**
 * Reopened own mail and inline default-size spans keep consistent text size.
 */

import { Window } from "happy-dom";

import { dropOwnInkForEditing, dropOwnWrapperForEditing } from "@/lib/mail/editor-html";
import { sanitizeEmailHtml } from "@/lib/mail/email-html";
import { bodyWrapperStyle } from "@/lib/mail/text-style";

import { check, suite } from "./harness.mjs";

const win = new Window();
for (const key of ["window", "document", "DOMParser", "Node", "NodeFilter"]) {
  globalThis[key] = key === "window" ? win : win[key];
}

suite(async () => {
  // --- Reopening own mail for editing --------------------------------------
  const ownSent =
    `<div style="${bodyWrapperStyle({ font: "aptos", size: 12 })}">` +
    '<ul><li>First note.</li><li><span style="font-size:18pt;color:#1C668C">Heading note.</span></li></ul>' +
    '<div style="margin-top:16px;font-size:13px;line-height:1.5;color:#444">Astrid Holm</div>' +
    "</div>";

  const forEdit = dropOwnInkForEditing(ownSent);
  check(
    "own 12pt wrapper style is stripped before opening in the composer",
    !forEdit.includes("font-size:12pt") && !forEdit.includes("Aptos"),
    forEdit
  );
  check(
    "explicit inline size and custom colour inside the message stay",
    forEdit.includes("font-size:18pt") && forEdit.includes("#1C668C"),
    forEdit
  );
  check(
    "signature keeps its 13px size while dropping fixed #444 ink",
    forEdit.includes("font-size:13px") && !forEdit.includes("#444"),
    forEdit
  );

  // Edit as new runs sanitizeEmailHtml first, which turns 12pt into 14px.
  const editAsNew = dropOwnInkForEditing(sanitizeEmailHtml(ownSent));
  check(
    "sanitized own wrapper (14px) is also stripped before opening in the composer",
    !editAsNew.includes("font-size:14px") && !editAsNew.includes("Aptos"),
    editAsNew
  );

  // Another sender's styled div is left alone.
  const externalDiv = '<div style="font-size:11pt;font-family:Verdana">Notes from Bo.</div>';
  check(
    "a sender's own styled div is untouched by dropOwnWrapperForEditing",
    dropOwnWrapperForEditing(externalDiv) === externalDiv,
    dropOwnWrapperForEditing(externalDiv)
  );

  // --- Displaying our own bubble when a list item carries inline default size
  const withInlineDefault =
    `<div style="${bodyWrapperStyle({ font: "aptos", size: 12 })}">` +
    '<ul><li>First bullet.</li><li><span style="font-size: 12pt">Second bullet.</span></li>' +
    '<li><span style="font-size: 16px">Third bullet.</span></li>' +
    '<li><span style="font-size: 18pt">Big bullet.</span></li>' +
    '<li><span style="font-size: 9pt">Small bullet.</span></li></ul>' +
    '<div style="margin-top:16px;font-size:13px;line-height:1.5;color:#444">Astrid</div>' +
    '<blockquote><span style="font-size: 12pt">Quoted line.</span></blockquote>' +
    "</div>";

  const sanitized = sanitizeEmailHtml(withInlineDefault);
  const doc = new DOMParser().parseFromString(sanitized, "text/html");
  const spans = [...doc.querySelectorAll("li span")].map((el) => el.getAttribute("style") ?? "");
  check(
    "inline 12pt matching the 12pt wrapper is normalized to 14px",
    spans[0]?.includes("font-size:14px") && !spans[0]?.includes("12pt"),
    spans[0]
  );
  check(
    "inline 16px matching the 12pt wrapper is normalized to 14px",
    spans[1]?.includes("font-size:14px") && !spans[1]?.includes("16px"),
    spans[1]
  );
  check(
    "explicit larger 18pt span stays 18pt",
    spans[2]?.includes("18pt"),
    spans[2]
  );
  check(
    "explicit smaller 9pt span stays 9pt",
    spans[3]?.includes("9pt"),
    spans[3]
  );
  check(
    "signature keeps 13px",
    sanitized.includes("font-size:13px"),
    sanitized
  );
  const quotedSpan = doc.querySelector("blockquote span")?.getAttribute("style") ?? "";
  check(
    "quoted reply inside blockquote keeps its own 12pt size",
    quotedSpan.includes("12pt"),
    quotedSpan
  );
});
