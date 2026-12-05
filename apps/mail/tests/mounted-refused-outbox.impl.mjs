/**
 * The walk itself — see mounted-refused-outbox.test.mjs.
 *
 * Every fixture is invented. No line of them was in a real mailbox.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { MailPage } from "@/components/mail/MailPage";
import { SYNC_CHANGED_WINDOW_EVENT } from "@/lib/mail/local-store";
import { toast } from "@/lib/mail/toast";

import { waitFor } from "./mounted-dom.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = false;
toast.custom = () => "pill";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "ulla@aavang.example";
const SENDER = { name: "Ana Berg", email: "ana@kollektiv.example" };
const SECURITY_552 =
  "The mail server blocked this message or an attachment for security reasons (552).";

const SHED = {
  account: ACCOUNT,
  threadId: "shed-1",
  subject: "Roof repair plans",
  fromName: SENDER.name,
  fromEmail: SENDER.email,
  snippet: "Can you send the repair checklist?",
  lastAt: "2026-10-10T09:30:00.000Z",
  unread: false,
  messageCount: 1,
  tab: "other",
  externalParticipants: [SENDER],
};

const BENCH = {
  account: ACCOUNT,
  threadId: "bench-1",
  subject: "Harbor bench paint",
  fromName: "Viggo Dam",
  fromEmail: "viggo@torvet.example",
  snippet: "Did we order the green paint?",
  lastAt: "2026-10-09T08:00:00.000Z",
  unread: false,
  messageCount: 2,
  tab: "other",
  externalParticipants: [{ name: "Viggo Dam", email: "viggo@torvet.example" }],
};

const UNCONFIRMED_RFC = "<unconfirmed-bench@aavang.example>";

const tauriListeners = new Map();
window.__TAURI__ = {
  event: {
    listen: async (name, cb) => {
      const list = tauriListeners.get(name) ?? [];
      list.push(cb);
      tauriListeners.set(name, list);
      return () => {
        const cur = tauriListeners.get(name) ?? [];
        tauriListeners.set(
          name,
          cur.filter((fn) => fn !== cb)
        );
      };
    },
  },
};

function emitTauri(name, payload) {
  for (const cb of tauriListeners.get(name) ?? []) {
    cb({ payload });
  }
}

/* Minimal IndexedDB stub for drafts store, matching mounted-reader-thread. */
{
  const rows = new Map();
  const request = (result) => {
    const req = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const store = {
    get: (key) => request(rows.get(key) ?? undefined),
    getAll: () => request([...rows.values()]),
    put: (value) => request(rows.set(value.key, structuredClone(value))),
    delete: (key) => request(rows.delete(key)),
  };
  globalThis.indexedDB = {
    open: (name) => {
      const req = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => store,
          transaction: () => ({ objectStore: () => store }),
          close: () => {},
        },
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        if (name === "redd-plan-mail-drafts") req.onsuccess?.({ target: req });
        else {
          req.error = new Error("no such database in this suite");
          req.onerror?.({ target: req });
        }
      });
      return req;
    },
  };
}

let shedMessages = [
  {
    id: "s1",
    fromName: SENDER.name,
    fromEmail: SENDER.email,
    toEmails: [ACCOUNT],
    ccEmails: [],
    sentAt: "2026-10-10T09:30:00.000Z",
    bodyText: "Can you send the repair checklist?",
    own: false,
    rfcMessageId: "<shed-s1@kollektiv.example>",
  },
];

let shedOutbox = [];
let sentRfcId = null;

const benchMessages = [
  {
    id: "b1",
    fromName: "Viggo Dam",
    fromEmail: "viggo@torvet.example",
    toEmails: [ACCOUNT],
    ccEmails: [],
    sentAt: "2026-10-09T08:00:00.000Z",
    bodyText: "Did we order the green paint?",
    own: false,
    rfcMessageId: "<bench-b1@torvet.example>",
  },
  {
    id: "b-sent",
    fromName: "You",
    fromEmail: ACCOUNT,
    toEmails: ["viggo@torvet.example"],
    ccEmails: [],
    sentAt: "2026-10-09T08:10:00.000Z",
    bodyText: "Yes, two tins arrive Friday.",
    own: true,
    rfcMessageId: UNCONFIRMED_RFC,
  },
];

const benchOutbox = [
  {
    id: "376",
    sendAt: "2026-10-09T08:09:00.000Z",
    account: ACCOUNT,
    threadId: "bench-1",
    toName: "Viggo Dam",
    subject: "Re: Harbor bench paint",
    bodyText: "Yes, two tins arrive Friday.",
    to: ["viggo@torvet.example"],
    cc: [],
    status: "unconfirmed",
    error: "The mail server did not confirm the send. Check Sent before you send it again.",
    rfcMessageId: UNCONFIRMED_RFC,
  },
];

setMailApiTransport(async (path, init) => {
  const url = new URL(path, "http://localhost:3473");
  const p = url.pathname;
  const json = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  if (p === "/api/mail/threads") return json({ threads: [SHED, BENCH], nextCursor: null });
  if (p === "/api/mail/thread") {
    const id = url.searchParams.get("id");
    if (id === "bench-1") {
      return json({
        thread: {
          account: ACCOUNT,
          threadId: "bench-1",
          subject: BENCH.subject,
          participants: ["You", "Viggo Dam"],
          messages: benchMessages,
          totalMessageCount: benchMessages.length,
          hasOlder: false,
          hasNewer: false,
          reply: {
            inReplyTo: "<bench-b1@torvet.example>",
            references: "<bench-b1@torvet.example>",
            to: ["viggo@torvet.example"],
            cc: [],
            allTo: ["viggo@torvet.example"],
            allCc: [],
          },
        },
      });
    }
    return json({
      thread: {
        account: ACCOUNT,
        threadId: "shed-1",
        subject: SHED.subject,
        participants: ["You", SENDER.name],
        messages: shedMessages,
        totalMessageCount: shedMessages.length,
        hasOlder: false,
        hasNewer: false,
        reply: {
          inReplyTo: "<shed-s1@kollektiv.example>",
          references: "<shed-s1@kollektiv.example>",
          to: [SENDER.email],
          cc: [],
          allTo: [SENDER.email],
          allCc: [],
        },
      },
    });
  }
  if (p === "/api/mail/outbox") {
    const id = url.searchParams.get("threadId");
    return json({ messages: id === "bench-1" ? benchOutbox : shedOutbox });
  }
  if (p === "/api/mail/send") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    sentRfcId = body.rfcMessageId ?? "<generated-552@aavang.example>";
    return json({ ok: true, id: "queued-375", outboxId: 375, threadId: "shed-1" });
  }
  if (p === "/api/mail/scheduled") return json({ messages: [] });
  if (p === "/api/mail/snoozed")
    return json(url.searchParams.get("countOnly") ? { count: 0 } : { threads: [] });
  if (p === "/api/mail/autoreply") return json({ autoReplies: [] });
  if (p.startsWith("/api/mail/folders")) return json({ folders: [] });
  if (p === "/api/mail/contacts") return json({ contacts: [], sources: [] });
  if (p === "/api/mail/contact-lists") return json({ lists: [] });
  return json({});
});

const clickEl = (el) => {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  }
};

const openThreadBySubject = async (subject) => {
  const leaf = [...document.querySelectorAll("*")].filter(
    (e) => e.childElementCount === 0 && (e.textContent || "").includes(subject)
  );
  assert(leaf.length > 0, `thread row for "${subject}" exists`);
  clickEl(leaf[leaf.length - 1]);
};

async function main() {
  let root;
  try {
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById("root"));
    root.render(
      React.createElement(MailPage, {
        accounts: [ACCOUNT],
        viewerId: "refused-outbox-viewer",
        ownAddresses: [ACCOUNT],
      })
    );

    assert(await waitFor(() => (document.body.textContent || "").includes(SHED.subject)), "list loaded");
    await openThreadBySubject(SHED.subject);
    assert(
      await waitFor(() => (document.body.textContent || "").includes("Can you send the repair checklist?")),
      "shed thread opened"
    );

    // 1. Open composer, write reply, click Send -> queued as outboxId 375.
    const replyBtn = [...document.querySelectorAll("button")].find(
      (b) => (b.textContent || "").trim() === "Reply"
    );
    assert(replyBtn, "Reply button is present");
    clickEl(replyBtn);
    const editor = await waitFor(() => document.querySelector(".ql-editor"));
    assert(editor, "reply editor opened");
    editor.innerHTML = "<p>Sending the checklist archive now.</p>";
    editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    await sleep(60);

    const sendBtn = [...document.querySelectorAll("button")].find(
      (b) => /^send \(/i.test(b.getAttribute("title") || "") && !b.disabled
    );
    assert(sendBtn, "Send button is present");
    clickEl(sendBtn);
    await sleep(200);
    window.dispatchEvent(new window.Event("pagehide"));
    assert(await waitFor(() => Boolean(sentRfcId), 3000), "send request fired with rfcMessageId");

    // 2. Gmail refuses with 552 security block -> outbox row 375 marked failed + Tauri event fires.
    shedOutbox = [
      {
        id: "375",
        sendAt: "2026-10-10T09:35:00.000Z",
        account: ACCOUNT,
        threadId: "shed-1",
        toName: SENDER.name,
        subject: "Re: Roof repair plans",
        bodyText: "Sending the checklist archive now.",
        to: [SENDER.email],
        cc: [],
        status: "failed",
        error: SECURITY_552,
        rfcMessageId: sentRfcId,
      },
    ];
    emitTauri("mail-sync-send-failed", {
      account: ACCOUNT,
      id: 375,
      subject: "Re: Roof repair plans",
      error: SECURITY_552,
    });

    assert(
      await waitFor(() => (document.body.textContent || "").includes("Not sent"), 3000),
      "failed bubble shows Not sent"
    );
    pass("552 refusal marks the open-thread bubble as Not sent");

    // 3. Four seconds later, IMAP pulls Gmail's phantom copy with the exact same RFC Message-ID.
    shedMessages = [
      ...shedMessages,
      {
        id: "gmail-phantom-1",
        fromName: "You",
        fromEmail: ACCOUNT,
        toEmails: [SENDER.email],
        ccEmails: [],
        sentAt: "2026-10-10T09:35:04.000Z",
        bodyText: "Sending the checklist archive now.",
        own: true,
        rfcMessageId: sentRfcId,
      },
    ];
    window.dispatchEvent(
      new CustomEvent(SYNC_CHANGED_WINDOW_EVENT, {
        detail: { account: ACCOUNT, threadId: "shed-1" },
      })
    );
    await sleep(700);

    assert.equal(
      document.querySelector('[data-message-id="gmail-phantom-1"]'),
      null,
      "phantom server copy must not be rendered as a Sent bubble"
    );
    const failedCaption = [...document.querySelectorAll("[title]")].find(
      (el) => el.getAttribute("title") === SECURITY_552
    );
    assert(failedCaption, "failed bubble still carries the 552 security-block reason");
    assert(
      (failedCaption.textContent || "").includes("Not sent") &&
        (failedCaption.textContent || "").includes("Retry") &&
        (failedCaption.textContent || "").includes("Edit") &&
        (failedCaption.textContent || "").includes("Delete"),
      `failed caption keeps Retry / Edit / Delete: ${failedCaption.textContent}`
    );
    pass("phantom synced copy after IMAP refresh does not replace the failed bubble");

    // 4. Switch to bench-1 (also verifies unconfirmed yields to a real Sent copy!), then back to shed-1.
    await openThreadBySubject(BENCH.subject);
    assert(
      await waitFor(() => Boolean(document.querySelector('[data-message-id="b-sent"]')), 3000),
      "unconfirmed real synced copy is rendered on bench-1"
    );
    assert.equal(
      document.querySelector('[data-message-id="outbox-376"]'),
      null,
      "unconfirmed outbox row yields once the real Sent copy is present"
    );
    const sentBox = document.querySelector('[data-message-id="b-sent"] .mail-bubble-box');
    assert(sentBox && !sentBox.className.includes("border-dashed"), "real Sent copy has solid border");
    pass("unconfirmed outbox row still yields cleanly to a real synced Sent copy");

    await openThreadBySubject(SHED.subject);
    assert(
      await waitFor(() => Boolean(document.querySelector('[data-message-id="outbox-375"]')), 3000),
      "reopening shed-1 renders persistent failed outbox row 375"
    );
    assert.equal(
      document.querySelector('[data-message-id="gmail-phantom-1"]'),
      null,
      "reopening shed-1 still hides the phantom Gmail copy"
    );
    const reopenedBox = document.querySelector('[data-message-id="outbox-375"] .mail-bubble-box');
    assert(reopenedBox?.className.includes("border-dashed"), "reopened failed bubble stays dashed");
    const reopenedCaption = document.querySelector(`[data-message-id="outbox-375"] [title="${SECURITY_552}"]`);
    assert(reopenedCaption, "reopened failed bubble keeps the 552 security-block reason");
    pass("reopening the thread still shows the dashed Not sent bubble and hides the phantom copy");

    root.unmount();
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

void main();
