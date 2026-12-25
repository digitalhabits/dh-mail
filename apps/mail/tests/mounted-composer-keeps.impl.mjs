/** The walks: see mounted-composer-keeps.test.mjs. Every fixture is invented. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { MailPage } from "@/components/mail/MailPage";
import { recipientsFromEmails } from "@/lib/mail/contact-list-types";
import { threadDraftKey } from "@/lib/mail/local-drafts";
import { notifyScheduledChanged } from "@/lib/mail/scheduled-events";

import { waitFor } from "./mounted-dom.mjs";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "ulla@aavang.example";
const ASTA = { name: "Asta Holm", email: "asta@haveklub.example" };
const RAGNA = { name: "Ragna Lund", email: "ragna@haveklub.example" };
const SUBJECT = "Plant sale on the square";
const WORDS = "Can you bring a table?";
const ROW = {
  account: ACCOUNT, threadId: "plants-1", subject: SUBJECT, fromName: ASTA.name, fromEmail: ASTA.email,
  snippet: "Forty tomato plants.", lastAt: "2026-08-21T07:45:00.000Z", unread: false, messageCount: 1,
  tab: "other", externalParticipants: [ASTA],
};
const THREAD = {
  account: ACCOUNT, threadId: "plants-1", subject: SUBJECT, participants: ["You", ASTA.name],
  messages: [{
    id: "p1", fromName: ASTA.name, fromEmail: ASTA.email, toEmails: [ACCOUNT], ccEmails: [],
    sentAt: "2026-08-21T07:45:00.000Z", bodyText: WORDS, own: false, rfcMessageId: "<plants-p1@haveklub.example>",
  }],
  totalMessageCount: 1, hasOlder: false, hasNewer: false,
  reply: {
    inReplyTo: "<plants-p1@haveklub.example>", references: "<plants-p1@haveklub.example>",
    to: [ASTA.email], cc: [], allTo: [ASTA.email], allCc: [],
  },
};

/** The drafts database, kept in a Map: Node has no IndexedDB. */
const draftRows = new Map();
{
  const request = (result) => {
    const req = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const store = {
    get: (key) => request(draftRows.get(key)),
    getAll: () => request([...draftRows.values()]),
    put: (value) => request(draftRows.set(value.key, structuredClone(value))),
    delete: (key) => request(draftRows.delete(key)),
  };
  const db = {
    objectStoreNames: { contains: () => true }, createObjectStore: () => store,
    transaction: () => ({ objectStore: () => store }), close: () => {},
  };
  globalThis.indexedDB = {
    open: (name) => {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        if (name === "redd-plan-mail-drafts") return req.onsuccess?.({ target: req });
        req.error = new Error("no such database in this suite");
        req.onerror?.({ target: req });
      });
      return req;
    },
  };
}
const KEY = threadDraftKey(ACCOUNT, "plants-1");
draftRows.set(KEY, {
  key: KEY, kind: "thread", account: ACCOUNT, threadId: "plants-1", mode: "reply", body: "<p>I can bring one.</p>",
  toList: recipientsFromEmails([ASTA.email]), ccList: [], showCc: false, bccList: recipientsFromEmails([RAGNA.email]), editRecipients: false, includeSignature: false,
  fromAccount: ACCOUNT, replyFocus: false, attachments: [], updatedAt: Date.now(),
});

const sends = [];
/** The scheduled replies, and what happened to them and to the sends, in order. */
let held = [];
const calls = [];
setMailApiTransport(async (path, init) => {
  const { pathname: p, searchParams } = new URL(path, "http://localhost:3473");
  const answers = {
    "/api/mail/threads": { threads: [ROW], nextCursor: null },
    "/api/mail/thread": { thread: THREAD },
    "/api/mail/snoozed": searchParams.get("countOnly") ? { count: 0 } : { threads: [] },
    "/api/mail/autoreply": { autoReplies: [] },
    "/api/mail/folders": { folders: [] },
    "/api/mail/contacts": { contacts: [], sources: [] },
    "/api/mail/contact-lists": { lists: [] },
  };
  if (p === "/api/mail/send") {
    sends.push(JSON.parse(String(init?.body ?? "{}")));
    calls.push("send");
  }
  if (p === "/api/mail/scheduled") {
    if (init?.method === "POST") {
      const asked = JSON.parse(String(init.body));
      calls.push(`${asked.action} ${asked.id}`);
      if (asked.action !== "files") held = held.filter((m) => m.id !== asked.id);
    }
    answers[p] = { messages: held };
  }
  const body = p === "/api/mail/send" ? { ok: true, id: "sent-1", threadId: "sent-1" } : (answers[p] ?? {});
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
});

const clickEl = (el) => {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
};
const buttons = () => [...document.querySelectorAll("button")];
const byTitle = (re) => buttons().find((b) => re.test((b.getAttribute("title") || "") + (b.getAttribute("aria-label") || "")));
const byText = (re) => buttons().find((b) => re.test((b.textContent || "").trim()));
const editor = () => document.querySelector(".ql-editor");
const editorWords = () => (editor() ? (editor().textContent || "").trim() : null);
const pageText = () => document.body.textContent || "";
const writeReply = (html) => {
  editor().innerHTML = html;
  editor().dispatchEvent(new window.Event("input", { bubbles: true }));
};
/** Send with Command+Enter, and do not wait out the count. */
const sendNow = async () => {
  editor().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
  await sleep(300);
  window.dispatchEvent(new window.Event("pagehide"));
  await sleep(500);
};
const undoButton = () => [...document.querySelectorAll("[data-undo-slot-button]")].at(-1) ?? byText(/^undo/i);
const discard = async () => {
  clickEl(byTitle(/^discard/i));
  await sleep(300);
  const sure = byText(/^discard$/i);
  if (sure) clickEl(sure);
  await sleep(400);
};

async function main() {
  try {
    document.body.innerHTML = '<div id="root"></div>';
    const root = createRoot(document.getElementById("root"));
    root.render(React.createElement(MailPage, { accounts: [ACCOUNT], viewerId: "composer-keeps-viewer", ownAddresses: [ACCOUNT] }));
    await waitFor(() => pageText().includes(SUBJECT));
    clickEl([...document.querySelectorAll("*")].filter((e) => e.childElementCount === 0 && (e.textContent || "").includes(SUBJECT)).at(-1));
    await waitFor(() => pageText().includes(WORDS) && editorWords() === "I can bring one.");

    // The stored reply has a blind copy.
    assert(/Bcc\s*ragna/i.test(pageText()), "the folded line names the blind copy");
    pass("a reply shows its blind copy without opening the recipients");

    await discard();
    assert.equal(editorWords(), null, "the reply is discarded");
    clickEl(undoButton());
    await waitFor(() => editorWords() === "I can bring one.");
    assert(/Bcc\s*ragna/i.test(pageText()), "and Undo puts the blind copy back");
    pass("Undo after a discard puts the blind copy back");

    await sendNow();
    assert.equal(sends.length, 1, "the reply goes");
    assert.deepEqual(sends[0].bcc, [RAGNA.email], "with its blind copy");
    clickEl(byTitle(/^reply/i));
    await waitFor(() => editor());
    assert(!pageText().includes("Bcc"), "the next reply names no blind copy");
    writeReply("<p>And two chairs.</p>");
    await sleep(300);
    await sendNow();
    assert.equal(sends.length, 2, "the next reply goes");
    assert.equal(sends[1].bcc?.length ?? 0, 0, "to nobody out of sight");
    pass("a blind copy does not go on to the next reply");

    // A key pressed with the focus outside the text, over a written reply.
    const press = async (init) => {
      document.activeElement?.blur?.();
      document.body.dispatchEvent(new window.KeyboardEvent("keydown", { metaKey: true, bubbles: true, cancelable: true, ...init }));
      await sleep(400);
    };
    const REPLY = { key: "r", code: "KeyR" };
    const FORWARD = { key: "f", code: "KeyF", shiftKey: true };
    const stored = () => String(draftRows.get(KEY)?.body ?? "");
    await press(REPLY);
    assert(editor(), "the key opens a reply");
    await press(REPLY);
    assert.equal(editorWords(), null, "and shuts it while it is empty");
    await press(REPLY);
    writeReply("<p>Half a thought.</p>");
    await sleep(1200);
    assert(stored().includes("Half a thought"), "the draft is stored");
    await press(REPLY);
    assert.equal(editorWords(), "Half a thought.", "a second press keeps the words");
    assert(stored().includes("Half a thought"), "and the draft");
    pass("a second press of Reply does not throw a written reply away");

    await press(FORWARD);
    assert(byText(/^forward$/i) || pageText().includes("Forwarded message"), "the composer is a forward");
    assert.equal(editorWords(), "Half a thought.", "with the words of the reply");
    await sleep(1200);
    assert(stored().includes("Half a thought"), "also in the stored draft");
    assert.equal(draftRows.get(KEY)?.mode, "forward");
    await press(FORWARD);
    assert.equal(editorWords(), "Half a thought.", "and a second press keeps them");
    pass("Forward over a half-written reply keeps the words");

    // A forward with nothing in it but a file of the writer's own.
    writeReply("");
    await sleep(300);
    const input = [...document.querySelectorAll('input[type="file"]')].find((i) => i.multiple);
    const file = new window.File(["green"], "paint.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await waitFor(() => pageText().includes("paint.txt"));
    await press(FORWARD);
    assert(editor() && pageText().includes("paint.txt"), "a second press keeps the file");
    pass("a second press of Forward does not throw an attached file away");

    // Edit on a scheduled reply, then Send, Undo, and Send again.
    await discard();
    const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const holdOne = async (id) => {
      held = [{ id, sendAt: inTwoDays, account: ACCOUNT, threadId: "plants-1", toName: ASTA.name, subject: `Re: ${SUBJECT}`, bodyText: "I come at nine.", to: [ASTA.email], cc: [], status: "waiting" }];
      notifyScheduledChanged();
      await waitFor(() => byText(/^edit$/i));
      calls.length = 0;
      clickEl(byText(/^edit$/i));
      await waitFor(() => editorWords() === "I come at nine.");
      assert.deepEqual(calls, [`files ${id}`], "Edit reads the files, and changes nothing");
      calls.length = 0;
      writeReply("<p>I come at ten.</p>");
      await sleep(300);
    };
    /** Send, and Undo inside the count. */
    const sendAndUndo = async () => {
      editor().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
      await sleep(300);
      assert.equal(editorWords(), null, "Send shuts the composer");
      clickEl(undoButton());
      await waitFor(() => editorWords() === "I come at ten.");
      await sleep(300);
    };
    await holdOne("held-1");
    await sendAndUndo();
    assert.deepEqual(calls, [], "nothing went, and nothing was cancelled");
    await sendNow();
    assert.deepEqual(calls, ["cancel held-1", "send"], "the original is taken off, then the edit goes");
    assert.equal(sends.at(-1).sendAt, inTwoDays, "at the time it had");
    pass("an edited scheduled reply goes once, also after Undo");

    await holdOne("held-2");
    await sleep(1200);
    assert.equal(draftRows.get(KEY)?.replacesScheduled?.id, "held-2", "the stored draft names the original");
    // It went, or was cancelled elsewhere, while the edit was open.
    held = [];
    const before = sends.length;
    await sendNow();
    assert.equal(sends.length, before, "the edit does not go without a word");
    await waitFor(() => editorWords() === "I come at ten.");
    await sendNow();
    assert.equal(sends.length, before + 1, "a second Send sends it");
    pass("an edit whose original is gone can still be sent");

    root.unmount();
    process.exit(0);
  } catch (err) {
    console.error("the walk failed:", err);
    process.exit(1);
  }
}

void main();
