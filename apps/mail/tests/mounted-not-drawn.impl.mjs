/** The walk itself: see mounted-not-drawn.test.mjs. Fixtures invented. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { MailBubble } from "@/components/mail/MailBubble";
import { MailErrorBoundary } from "@/components/mail/MailErrorBoundary";
import { decodeHtmlEntities } from "@/lib/html-entities";
import { setMailApiTransport } from "@/lib/mail/api";
import { previewText } from "@/lib/mail/preview-text";

import { waitFor as wait } from "./mounted-dom.mjs";

const waitFor = async (test, what) => assert(await wait(test), what);

const pass = (line) => console.log(`PASS  ${line}`);
const text = () => document.body.textContent || "";
setMailApiTransport(async () => new Response("{}", { status: 200 }));

const logged = [];
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd === "mail_diag_log") logged.push(args.line);
    if (cmd === "mail_diagnostics_log") return "the log";
    if (cmd === "mail_diagnostics_save") return "/tmp/x.txt";
    return null;
  },
};

const h = React.createElement;
const Breaks = () => {
  throw new RangeError("words from the mail");
};

async function main() {
  try {
    assert.equal(decodeHtmlEntities("a &#9999999; b &#xFFFFFFF; c &#0; caf&#233;"), "a &#9999999; b &#xFFFFFFF; c &#0; café");
    assert.equal(previewText("Offer &#9999999; now"), "Offer &#9999999; now");
    pass("a number that is no character stays as it was written");

    document.body.innerHTML = '<div id="r"></div>';
    const root = createRoot(document.getElementById("r"));
    root.render(
      h(MailBubble, {
        account: "ulla@aavang.example",
        defaultAllowImages: false,
        isLatest: true,
        onPreviewAttachment: () => {},
        message: {
          id: "m1",
          fromName: "Merle",
          fromEmail: "merle@sangkor.example",
          toEmails: ["ulla@aavang.example"],
          ccEmails: [],
          sentAt: "2026-08-19T08:00:00.000Z",
          bodyText: "Half price &#9999999; today",
          own: false,
        },
      })
    );
    await waitFor(() => text().includes("Half price"), "the message with the bad number is drawn");
    pass("a message that holds one is drawn");

    root.render(
      h("div", null,
        h(MailErrorBoundary, { key: "1", part: "message" }, h(Breaks)),
        h(MailErrorBoundary, { key: "2", part: "message" }, h("p", null, "the next message")))
    );
    await waitFor(() => document.querySelector('[data-mail-not-drawn="message"]'), "the notice");
    assert(text().includes("the next message"), "the next message still stands");
    pass("one message that cannot be drawn leaves the others");

    await waitFor(() => logged.some((l) => l.includes("could not be drawn")), "the log line");
    assert(!logged.some((l) => l.includes("words from the mail")), "the error's own words stay out of the log");
    pass("the log says which part and which kind of error, and no more");

    root.render(h(MailErrorBoundary, { key: "w", part: "window" }, h(Breaks)));
    await waitFor(() => text().includes("Reload"), "the window's notice");
    const save = [...document.querySelectorAll("button")].find((b) => /diagnostics/i.test(b.textContent));
    save.click();
    await waitFor(() => text().includes("The file is saved."), "the report is saved");
    pass("a whole window that fails offers Reload and Save diagnostics");
    process.exit(0);
  } catch (err) {
    console.error("FAIL ", err);
    process.exit(1);
  }
}

void main();
