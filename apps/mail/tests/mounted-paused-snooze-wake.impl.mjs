/**
 * The walk itself — see mounted-paused-snooze-wake.test.mjs.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { useBatchActions } from "@/components/mail/use-batch-actions";
import { usePausedSnoozeWakes } from "@/components/mail/use-paused-snooze-wakes";
import { MAIL_THREADS_GONE_EVENT } from "@/components/mail/use-thread-removal";
import { setMailApiTransport } from "@/lib/mail/api";
import { hideRow, newHiddenRows } from "@/lib/mail/hidden-rows";
import { MAIL_LAST_LIVE_READ_KEY } from "@/lib/mail/storage-keys";
import { threadKey } from "@/lib/mail/thread-copies";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ME = "vera@mail.test";

const row = (threadId, lastAt, snoozedUntil) => ({
  account: ME,
  threadId,
  subject: `Subject ${threadId}`,
  fromName: "Ann Sender",
  fromEmail: "ann@sender.test",
  snippet: "",
  lastAt: new Date(lastAt).toISOString(),
  unread: false,
  messageCount: 1,
  tab: "people",
  ...(snoozedUntil ? { snoozedUntil: new Date(snoozedUntil).toISOString() } : {}),
});

const asked = [];
const posted = [];
let answer = [];
setMailApiTransport(async (path, init) => {
  asked.push(path);
  if (init?.method === "POST") {
    posted.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ success: true, threads: answer }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

let shown = [];
let setShown = null;
const hiddenRowsRef = { current: newHiddenRows() };
const listViewIdRef = { current: "view:inbox" };
function Inbox({ pauseState, inboxShown = true }) {
  const [threads, setThreads] = React.useState([row("a", Date.now() - 60_000)]);
  shown = threads;
  setShown = setThreads;
  usePausedSnoozeWakes({
    inboxShown,
    listEmails: [ME],
    pauseState,
    setThreads,
    viewerId: "viewer",
    listCacheKey: "inbox",
    hiddenRowsRef,
    listViewIdRef,
  });
  return null;
}

let batchActions = null;
let batchRemoved = [];
let batchHidden = [];
function BatchProbe({ initialRows }) {
  const [threads, setThreads] = React.useState(initialRows);
  const personRowOrderRef = React.useRef([]);
  batchActions = useBatchActions({
    threads,
    setThreads,
    viewMode: "people",
    selectedPersonKey: null,
    setSelected: () => {},
    setSelectedPersonKey: () => {},
    landOnPerson: () => {},
    removeThread: (key, alsoKeys = []) => {
      batchRemoved.push([key, ...alsoKeys]);
    },
    noteLeftOpenFolder: () => {},
    hideRemovedRows: (keys) => {
      batchHidden.push(...keys);
    },
    unhideRows: () => {},
    pushBatchUndo: () => "undo-1",
    dropMailUndo: () => {},
    selectedThreadsNow: () => threads,
    successorAfterSelection: () => null,
    clearMultiSelection: () => {},
    personRowOrderRef,
    snoozeMany: async () => {},
  });
  return null;
}

async function main() {
  const lastRead = Date.now() - 10 * 60_000;
  window.localStorage.setItem(MAIL_LAST_LIVE_READ_KEY, JSON.stringify({ [ME]: lastRead }));
  const now = Date.now();
  answer = [
    // Woke after the last read of the inbox: missing from the list on screen.
    row("earlier", now - 3 * 60 * 60_000, now - 60_000),
    // Wakes in a moment: late enough for a slow machine to draw the list first.
    row("soon", now - 2 * 60 * 60_000, now + 1500),
    // Wakes tomorrow.
    row("tomorrow", now - 60 * 60_000, now + 86_400_000),
  ];

  document.body.innerHTML = '<div id="r"></div>';
  const root = createRoot(document.getElementById("r"));
  try {
    const paused = { pausedUntil: Date.now() + 60 * 60_000, quietHours: [] };
    root.render(React.createElement(Inbox, { pauseState: paused }));
    // Until the woken snooze is shown, not a fixed time: the public Build's
    // machine is slower than 60 ms here (2026-12-20).
    for (let end = Date.now() + 5000; Date.now() < end && !shown.some((t) => t.threadId === "earlier"); ) await sleep(25);
    const since = new URL(asked[0], "http://x").searchParams.get("since");
    assert.equal(since, new Date(lastRead).toISOString(), "the snoozes are read back to the last live read");
    pass("the snoozes are read back to the last live read of the inbox");
    assert.deepEqual(shown.map((t) => t.threadId).sort(), ["a", "earlier"]);
    assert.equal(shown.find((t) => t.threadId === "earlier").snoozedUntil, undefined);
    pass("a snooze that woke since then is back in the paused inbox at once");

    for (let end = Date.now() + 8000; Date.now() < end && !shown.some((t) => t.threadId === "soon"); ) await sleep(25);
    assert.ok(shown.some((t) => t.threadId === "soon"), "the next snooze comes back when it wakes");
    assert.ok(!shown.some((t) => t.threadId === "tomorrow"), "a snooze still asleep stays away");
    pass("the next snooze comes back on time, and one still asleep stays away");

    // Delete a woken snooze from the paused inbox, then leave and return to Inbox
    // while the endpoint still reports the stale woken snooze: it must stay gone.
    const goneKey = threadKey({ account: ME, threadId: "earlier" });
    setShown((cur) => cur.filter((t) => t.threadId !== "earlier"));
    window.dispatchEvent(new CustomEvent(MAIL_THREADS_GONE_EVENT, { detail: [goneKey] }));
    root.render(React.createElement(Inbox, { pauseState: paused, inboxShown: false }));
    await sleep(30);
    root.render(React.createElement(Inbox, { pauseState: paused, inboxShown: true }));
    await sleep(80);
    assert.ok(
      !shown.some((t) => t.threadId === "earlier"),
      "a deleted woken snooze does not reappear when returning to a paused inbox"
    );
    pass("a deleted woken snooze stays gone after leaving and returning to a paused inbox");

    // A row soft-hidden in hiddenRowsRef is also skipped if an in-flight snooze poll lands.
    const hiddenKey = threadKey({ account: ME, threadId: "race-deleted" });
    hideRow(hiddenRowsRef.current, hiddenKey, listViewIdRef.current, Date.now() + 60_000);
    answer = [
      ...answer,
      row("race-deleted", now - 90_000, now - 10_000),
      // A brand-new snooze set after the earlier delete still wakes on time.
      row("earlier", now - 3 * 60 * 60_000, Date.now() + 80),
    ];
    root.render(React.createElement(Inbox, { pauseState: paused, inboxShown: false }));
    await sleep(30);
    root.render(React.createElement(Inbox, { pauseState: paused, inboxShown: true }));
    for (let end = Date.now() + 5000; Date.now() < end && !shown.some((t) => t.threadId === "earlier"); ) await sleep(25);
    assert.ok(
      !shown.some((t) => t.threadId === "race-deleted"),
      "a soft-hidden row is not resurrected by a snooze reread"
    );
    assert.ok(
      shown.some((t) => t.threadId === "earlier"),
      "a later snooze on the same thread still wakes when its new wake time arrives"
    );
    pass("soft-hidden rows stay gone while a newer snooze still wakes on time");

    // People view trashPerson expands folded alsoIn copies across mailboxes.
    const OTHER = "bo@mail.test";
    const foldedRow = {
      ...row("box-1", now - 30_000),
      alsoIn: [{ account: OTHER, threadId: "live-1" }],
    };
    posted.length = 0;
    batchRemoved = [];
    batchHidden = [];
    root.render(React.createElement(BatchProbe, { initialRows: [foldedRow] }));
    await sleep(40);
    await batchActions.trashPerson({
      key: "ann@sender.test",
      name: "Ann Sender",
      email: "ann@sender.test",
      emails: ["ann@sender.test"],
      threads: [foldedRow],
      unread: false,
      lastAt: foldedRow.lastAt,
      snippet: "",
      subject: foldedRow.subject,
    });
    const trashedPairs = posted
      .filter((p) => p.path === "/api/mail/trash")
      .map((p) => `${p.body.account}|${p.body.threadId}`)
      .sort();
    assert.deepEqual(
      trashedPairs,
      [`${OTHER}|live-1`, `${ME}|box-1`],
      "trashPerson trashes every folded copy across mailboxes"
    );
    assert.ok(
      batchHidden.includes(`${OTHER}|live-1`) && batchHidden.includes(`${ME}|box-1`),
      "trashPerson hides every folded copy"
    );
    pass("trashPerson in People view deletes and hides every folded copy across mailboxes");

    root.render(null);
    asked.length = 0;
    root.render(React.createElement(Inbox, { pauseState: { quietHours: [] } }));
    await sleep(60);
    assert.equal(asked.length, 0, "an inbox that is not paused reads its own list");
    pass("a mailbox that is not paused asks nothing of this");
  } finally {
    root.unmount();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
