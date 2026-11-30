/**
 * Mounted UI checks for MailBubble send states and local attachments.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { MailBubble } from "@/components/mail/MailBubble";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "sam@uni.example";
const LOCAL_WITH_FILE = {
  id: "local-1700000000000",
  fromName: "You",
  fromEmail: ACCOUNT,
  toEmails: ["alex@student.example"],
  ccEmails: [],
  sentAt: "2026-11-30T09:23:00.000Z",
  bodyText: "Here are the draft notes.",
  attachments: [
    {
      attachmentId: "local-0",
      filename: "Draft-notes.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 3_774_874,
    },
  ],
  own: true,
};

setMailApiTransport(async () => new Response("{}", { status: 200 }));

let root;
const text = () => document.body.textContent || "";
const bubbleBox = () => document.querySelector(".mail-bubble-box");

async function draw(props) {
  root.render(
    React.createElement(MailBubble, {
      account: ACCOUNT,
      defaultAllowImages: false,
      timeLabel: "09.23",
      onPreviewAttachment: () => {},
      ...props,
    })
  );
  await sleep(150);
}

async function main() {
  try {
    document.body.innerHTML = '<div id="r"></div>';
    root = createRoot(document.getElementById("r"));

    // 1. Sending state: dashed border, Sending… caption, NO clock time in corner,
    //    and attachment tile shows actual file size (3.6 MB) rather than "Sending…".
    await draw({ key: "s1", message: LOCAL_WITH_FILE, sendStatus: "sending" });
    assert(bubbleBox()?.className.includes("border-dashed"), "sending bubble has dashed border");
    assert(text().includes("Sending…"), "sending bubble shows Sending… caption");
    assert(!text().includes("09.23"), "sending bubble hides sent clock time");
    assert(text().includes("3.6 MB"), `attachment tile shows file size: ${text()}`);
    pass("sending bubble is dashed, hides clock time, and shows file size on attachment");

    // 2. Confirmed local bubble (waiting for Sent sync): solid border, shows clock time,
    //    and attachment tile STILL shows 3.6 MB (never "Sending…").
    await draw({ key: "s2", message: LOCAL_WITH_FILE, sendStatus: undefined });
    assert(!bubbleBox()?.className.includes("border-dashed"), "confirmed bubble has solid border");
    assert(text().includes("09.23"), "confirmed bubble shows clock time");
    assert(text().includes("3.6 MB"), "confirmed local attachment shows file size");
    assert(!text().includes("Sending…"), `confirmed bubble never says Sending…: ${text()}`);
    pass("confirmed local bubble is solid and never shows Sending… on its attachment");

    // 3. Waiting for connection state: dashed border + clear caption + Try now / Edit / Cancel.
    let retried = 0;
    await draw({
      key: "s3",
      message: LOCAL_WITH_FILE,
      sendStatus: "waiting",
      onRetrySend: () => {
        retried += 1;
      },
      onEditSend: () => {},
      onCancelSend: () => {},
    });
    assert(bubbleBox()?.className.includes("border-dashed"), "waiting bubble has dashed border");
    assert(text().includes("Waiting for connection…"), `waiting caption shown: ${text()}`);
    assert(!text().includes("09.23"), "waiting bubble hides clock time");
    const tryBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Try now");
    assert(tryBtn, "Try now button is present");
    tryBtn.click();
    assert.equal(retried, 1);
    pass("waiting-for-connection bubble shows dashed border and Try now / Edit / Cancel");

    // 4. Unconfirmed state (dropped mid-flight): amber dashed border + Check Sent button.
    let checked = 0;
    await draw({
      key: "s4",
      message: LOCAL_WITH_FILE,
      sendStatus: "unconfirmed",
      onRetrySend: () => {
        checked += 1;
      },
    });
    assert(bubbleBox()?.className.includes("border-dashed"), "unconfirmed bubble has dashed border");
    assert(text().includes("Delivery not confirmed"), `unconfirmed caption shown: ${text()}`);
    const checkBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Check Sent");
    assert(checkBtn, "Check Sent button is present");
    checkBtn.click();
    assert.equal(checked, 1);
    pass("unconfirmed bubble warns clearly and offers Check Sent");
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

void main();
