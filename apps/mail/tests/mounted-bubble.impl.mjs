/**
 * The walk itself — see mounted-bubble.test.mjs. Fixtures invented.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { MailBubble } from "@/components/mail/MailBubble";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "ulla@aavang.example";
const FROM_MERLE = {
  id: "m1",
  fromName: "Merle Mikkelsen",
  fromEmail: "merle@sangkor.example",
  toEmails: [ACCOUNT, "tea@aavang.example"],
  ccEmails: [],
  sentAt: "2026-08-19T08:00:00.000Z",
  bodyText: "Can we move to Thursday?",
  own: false,
};

// A file read answers with an invented invitation; everything else is empty.
const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:choir-thursday@sangkor.example",
  "DTSTART:20260827T170000Z",
  "DTEND:20260827T190000Z",
  "SUMMARY:Choir practice in the small hall",
  "ORGANIZER;CN=Merle Mikkelsen:mailto:merle@sangkor.example",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");
setMailApiTransport(async (path) =>
  /attachment/.test(path) ? new Response(ICS, { status: 200 }) : new Response("{}", { status: 200 })
);

let root;
const text = () => document.body.textContent || "";
const buttonByText = (label) => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === label);
async function draw(props) {
  root.render(
    React.createElement(MailBubble, {
      account: ACCOUNT,
      defaultAllowImages: false,
      isLatest: true,
      onPreviewAttachment: () => {},
      ...props,
    })
  );
  await sleep(200);
}

async function main() {
  try {
    document.body.innerHTML = '<div id="r"></div>';
    root = createRoot(document.getElementById("r"));

    await draw({ message: FROM_MERLE, meta: { sender: true, added: ["tea@aavang.example"], removed: [] } });
    assert(text().includes("Can we move to Thursday?"), "the words are there");
    assert(text().includes("Merle Mikkelsen · Added tea@aavang.example"), `the line names the sender and who was added: ${text().slice(0, 200)}`);
    pass("the line over a message names its sender and who was added");

    await draw({ message: { ...FROM_MERLE, own: true, fromName: "Ulla", fromEmail: "ulla@choir.example" }, meta: { sender: true, added: [], removed: [] } });
    assert(text().includes("ulla@choir.example"), "our own message is named by the address it went from");
    assert(!/\bYou\b/.test(text().replace("Can we move", "")), "not as You");
    pass("our own message is named by its address, not You");

    await draw({ key: "n1", message: { ...FROM_MERLE, bodyText: "", notLoaded: "body" } });
    assert(document.querySelector("[role=status]")?.textContent.includes("Could not load this message"), "an unread body says so");
    await draw({ key: "n2", message: { ...FROM_MERLE, notLoaded: "files" } });
    assert(text().includes("Could not load the files") && text().includes("Can we move to Thursday?"), "so do unread files");
    await draw({ key: "n3", message: FROM_MERLE });
    assert(!text().includes("Could not load"), "a message that came whole does not");
    pass("a message says when its words or its files could not be read");

    // A sender's first message in a thread shows the address it came from:
    // the address alone, and with the name where the line names the sender.
    const line = () => document.querySelector("p[title]")?.textContent ?? "";
    await draw({ key: "a1", message: FROM_MERLE, meta: { sender: false, address: true, added: [], removed: [] } });
    assert(line() === "merle@sangkor.example", `the line is the address alone: ${line()}`);
    await draw({ key: "a2", message: FROM_MERLE, meta: { sender: true, address: true, added: [], removed: [] } });
    assert(line() === "Merle Mikkelsen <merle@sangkor.example>", `the name and the address: ${line()}`);
    await draw({ key: "a3", message: FROM_MERLE, meta: { sender: false, address: false, added: [], removed: [] } });
    assert(!text().includes("merle@sangkor.example"), "a later message from the same sender has no line");
    await draw({ key: "a4", message: { ...FROM_MERLE, own: true, fromEmail: ACCOUNT }, meta: { sender: false, address: true, added: [], removed: [] } });
    assert(!text().includes(ACCOUNT), "our own message does not show our address");
    pass("a sender's first message shows the address it came from");

    // Bcc is on our own copy only. It shows with the other fields when the
    // details open, and never on a message from somebody else.
    const openDetails = () => {
      const words = [...document.querySelectorAll("*")].filter((el) => el.children.length === 0 && (el.textContent || "").includes("Can we move to Thursday?"));
      words[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    };
    // A key each, so each bubble starts with its details shut.
    await draw({ key: "m2", message: { ...FROM_MERLE, id: "m2", own: true, fromEmail: ACCOUNT, bccEmails: ["bo@hidden.example"] } });
    openDetails();
    await sleep(100);
    assert(text().includes("Bcc: bo@hidden.example"), `our own message shows its Bcc: ${text().slice(0, 300)}`);
    await draw({ key: "m3", message: { ...FROM_MERLE, id: "m3", bccEmails: ["bo@hidden.example"] } });
    openDetails();
    await sleep(100);
    assert(text().includes("To: "), `the details are open: ${text().slice(0, 300)}`);
    assert(!text().includes("bo@hidden.example"), "a message from somebody else does not");
    pass("the details of our own message show its Bcc, and no other message does");

    await draw({
      message: {
        ...FROM_MERLE,
        attachments: [
          { attachmentId: "a1", filename: "seating-plan.txt", mimeType: "text/plain", size: 812 },
          { attachmentId: "a2", filename: "invite.ics", mimeType: "text/calendar", size: 900 },
        ],
      },
    });
    assert(document.querySelector('button[title="seating-plan.txt"]'), "the file is a chip under the words");
    await sleep(400);
    assert(text().includes("Choir practice in the small hall"), `the invitation is a card with its event: ${text().slice(0, 300)}`);
    pass("its files show as chips under the words, and an invitation as a card");

    let retried = 0;
    let edited = 0;
    await draw({ message: { ...FROM_MERLE, own: true }, sendStatus: "sending" });
    assert(text().includes("Sending"), "on its way, it says Sending");
    await draw({ message: { ...FROM_MERLE, own: true }, sendStatus: "failed", onRetrySend: () => retried++, onEditSend: () => edited++ });
    assert(text().includes("Not sent"), "failed, it says Not sent");
    buttonByText("Retry").click();
    buttonByText("Edit").click();
    assert.equal(retried, 1, "Retry sends again");
    assert.equal(edited, 1, "Edit opens it to edit");
    pass("a message on its way says Sending; one that failed says Not sent, with Retry and Edit");

    root.unmount();
    process.exit(0);
  } catch (err) {
    console.error("the bubble walk failed:", err);
    process.exit(1);
  }
}

void main();
