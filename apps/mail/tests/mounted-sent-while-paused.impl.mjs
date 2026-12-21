/**
 * The walk itself — see mounted-sent-while-paused.test.mjs.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { useMailPause } from "@/components/mail/use-mail-pause";
import { noteLiveRead } from "@/components/mail/use-paused-snooze-wakes";
import { useMoveActions } from "@/components/mail/use-thread-actions";
import { useThreadListData } from "@/components/mail/use-thread-list-data";
import { setMailApiTransport } from "@/lib/mail/api";
import { mailListCacheKey, readCachedList, writeCachedList } from "@/lib/mail/list-cache";
import { readLastLiveReads, writeLiveReads } from "@/lib/mail/pause-cut-off";
import { MAIL_PAUSE_KEY } from "@/lib/mail/storage-keys";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAUSED = "paused@mail.example";
const LIVE = "live@mail.example";
const HIDDEN = "hidden@mail.example";
const LATER = Date.now() + 60 * 60_000;

/** Every list request: the folder and the mailbox it asked. */
let asked = [];
setMailApiTransport(async (path) => {
  const url = new URL(path, "http://localhost");
  // The hidden mailbox, as the providers list it.
  if (url.pathname === "/api/gmail/accounts") {
    return new Response(JSON.stringify({ accounts: [{ email: HIDDEN, inMailTab: false }, { email: LIVE, inMailTab: true }] }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname === "/api/mail/snoozed") {
    if (url.searchParams.get("q")) {
      asked.push({
        folder: "snoozed",
        account: url.searchParams.get("account"),
        q: url.searchParams.get("q"),
        includeDeleted: false,
        includeHidden: false,
      });
    }
    return new Response(JSON.stringify({ success: true, threads: [], nextCursor: null }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname === "/api/mail/folders/move") {
    return new Response(JSON.stringify({ success: true, folderName: "Inbox", movedOut: false }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname === "/api/mail/threads") {
    asked.push({
      folder: url.searchParams.get("folder") ?? "inbox",
      account: url.searchParams.get("account"),
      q: url.searchParams.get("q"),
      includeDeleted: url.searchParams.get("includeDeleted") === "1",
      includeHidden: url.searchParams.get("includeHidden") === "1",
    });
  }
  // The folder walk below: each folder answers with one row of its own, Junk slowly.
  let threads = [];
  if (url.pathname === "/api/mail/threads" && rowsByFolder) {
    const folder = url.searchParams.get("folder") ?? "inbox";
    if (folder === "junk") await sleep(250);
    threads = url.searchParams.get("account") === PAUSED ? (rowsByFolder[folder] ?? []) : [];
  }
  return new Response(JSON.stringify({ success: true, threads, nextCursor: null }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** When set, the rows each folder answers with. */
let rowsByFolder = null;
const row = (id) => ({
  account: PAUSED,
  threadId: id,
  subject: id,
  fromName: "Ann",
  fromEmail: "ann@mail.example",
  snippet: "",
  lastAt: "2026-11-01T10:00:00.000Z",
  unread: false,
  messageCount: 1,
  tab: "other",
});

/** The rows on screen, as the hook last gave them. */
let shown = [];
function Walker({ folder, pauseState }) {
  const data = useThreadListData({
    viewerId: "walker",
    pageSnapKey: "snap-walk",
    initialList: null,
    // Two mailboxes: each is asked on its own, and its answer lands on its own.
    accountCount: 2,
    accountEmails: [PAUSED, LIVE],
    mailboxScopeEmails: [],
    folder,
    activeFolder: null,
    debouncedSearch: "",
    searchScopeKey: "",
    pauseState,
    noneFetching: true,
    mailSurfaceRef: { current: null },
    reconcileSelection: () => {},
  });
  shown = data.threads.map((t) => t.threadId);
  return null;
}

function List({ folder, accounts, pauseState, noneFetching, search = "" }) {
  useThreadListData({
    viewerId: "viewer",
    pageSnapKey: `snap-${folder}`,
    initialList: null,
    accountCount: accounts.length,
    accountEmails: accounts,
    mailboxScopeEmails: [],
    folder,
    activeFolder: null,
    debouncedSearch: search,
    searchScopeKey: "",
    pauseState,
    noneFetching,
    mailSurfaceRef: { current: null },
    reconcileSelection: () => {},
  });
  return null;
}

async function mount(props) {
  // The last mount's open does a second, fresh read after its first one:
  // let it land before this mount counts.
  await sleep(200);
  asked = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(React.createElement(List, props));
  await sleep(150);
  root.unmount();
  host.remove();
  return asked;
}

const onePaused = { quietHours: [], accounts: { [PAUSED]: { pausedUntil: LATER } } };
const allPaused = { quietHours: [], pausedUntil: LATER };

async function walk() {
  // The inbox still skips the paused mailbox: the pause works as before.
  {
    const list = await mount({ folder: "inbox", accounts: [LIVE, PAUSED], pauseState: onePaused, noneFetching: false });
    assert.ok(list.some((r) => r.account === LIVE), "the inbox asks the live mailbox");
    assert.ok(!list.some((r) => r.account === PAUSED), "the inbox does not ask the paused mailbox");
    pass("the inbox skips a paused mailbox");
  }

  // Sent asks the paused mailbox too.
  {
    const list = await mount({ folder: "sent", accounts: [LIVE, PAUSED], pauseState: onePaused, noneFetching: false });
    assert.ok(list.every((r) => r.folder === "sent"), "every request is for Sent");
    assert.ok(list.some((r) => r.account === PAUSED), "Sent asks the paused mailbox");
    assert.ok(list.some((r) => r.account === LIVE), "Sent asks the live mailbox");
    pass("Sent asks a paused mailbox");
  }

  // Everything paused, one mailbox: the inbox asks nothing, Sent still asks.
  {
    const inbox = await mount({ folder: "inbox", accounts: [PAUSED], pauseState: allPaused, noneFetching: true });
    assert.equal(inbox.length, 0, "a fully paused inbox asks nothing");
    const sent = await mount({ folder: "sent", accounts: [PAUSED], pauseState: allPaused, noneFetching: true });
    // One mailbox is asked in one request, with no mailbox named.
    assert.ok(sent.length > 0, "Sent asks while all mail is paused");
    assert.ok(sent.every((r) => r.folder === "sent"), "and asks only for Sent");
    pass("Sent is fetched while all mail is paused");
  }

  // A hidden mailbox: Sent asks it, the inbox does not.
  {
    const inbox = await mount({ folder: "inbox", accounts: [LIVE], pauseState: { quietHours: [] }, noneFetching: false });
    assert.ok(!inbox.some((r) => r.account === HIDDEN), "the inbox does not ask the hidden mailbox");
    const sent = await mount({ folder: "sent", accounts: [LIVE], pauseState: { quietHours: [] }, noneFetching: false });
    assert.ok(sent.some((r) => r.account === HIDDEN), "Sent asks the hidden mailbox");
    assert.ok(sent.some((r) => r.account === LIVE), "and the shown one");
    pass("Sent asks a hidden mailbox, the inbox does not");
  }

  // A search reaches a paused mailbox: the reader is asking for mail they
  // know is there (2026-10-20).
  {
    const list = await mount({ folder: "inbox", accounts: [LIVE, PAUSED], pauseState: onePaused, noneFetching: false, search: "invoice" });
    assert.ok(list.some((r) => r.q === "invoice" && r.account === PAUSED), "a search asks the paused mailbox");
    const all = await mount({ folder: "inbox", accounts: [PAUSED], pauseState: allPaused, noneFetching: true, search: "invoice" });
    assert.ok(all.some((r) => r.q === "invoice"), "a search asks while all mail is paused");
    pass("a search reaches a paused mailbox");
  }

  // A walk through the folders of a paused mailbox. Each list shows its own
  // rows. The paused inbox is not read, and it must not keep the rows of
  // the list before it, nor take the rows of a load that lands late: after
  // Sent, the inbox and every folder showed the Sent rows (2026-11-12).
  {
    await sleep(200);
    rowsByFolder = { sent: [row("sent-1")], junk: [row("junk-1")], archived: [row("archived-1")], inbox: [row("inbox-new")] };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const show = async (folder, wait) => {
      root.render(React.createElement(Walker, { folder, pauseState: allPaused }));
      await sleep(wait);
    };
    await show("sent", 300);
    assert.deepEqual(shown, ["sent-1"], "Sent shows the Sent rows");
    await show("archived", 300);
    assert.deepEqual(shown, ["archived-1"], "a folder is read in a pause, and shows its own rows");
    await show("inbox", 300);
    assert.deepEqual(shown, [], "the paused inbox is not read, and does not keep the folder's rows");
    // Junk answers slowly: the reader is back in the inbox before it lands.
    await show("junk", 50);
    await show("inbox", 500);
    assert.deepEqual(shown, [], "a folder's answer that lands late does not fill the inbox");
    root.unmount();
    host.remove();
    rowsByFolder = null;
    pass("each list of a paused mailbox shows its own rows");
  }

  // A search reaches a hidden mailbox, unless the reader turned that off.
  {
    localStorage.removeItem("mail-search-hidden-mailboxes");
    const on = await mount({ folder: "inbox", accounts: [LIVE], pauseState: { quietHours: [] }, noneFetching: false, search: "invoice" });
    assert.ok(on.some((r) => r.q === "invoice" && r.account === HIDDEN), "by default a search asks the hidden mailbox");
    localStorage.setItem("mail-search-hidden-mailboxes", "0");
    const off = await mount({ folder: "inbox", accounts: [LIVE], pauseState: { quietHours: [] }, noneFetching: false, search: "invoice" });
    assert.ok(!off.some((r) => r.account === HIDDEN), "turned off, it does not");
    assert.ok(!off.some((r) => r.includeHidden), "and does not ask the server for hidden mailboxes");
    localStorage.removeItem("mail-search-hidden-mailboxes");
    pass("a search reaches a hidden mailbox unless turned off");
  }

  // Searching on Snoozed forwards `q` to /api/mail/snoozed.
  {
    const reqs = await mount({ folder: "snoozed", accounts: [LIVE], pauseState: { quietHours: [] }, noneFetching: false, search: "nora" });
    assert.ok(reqs.some((r) => r.folder === "snoozed" && r.q === "nora"), "Snoozed search forwards q to /api/mail/snoozed");
    pass("searching on Snoozed forwards the query to /api/mail/snoozed");
  }

  // Toggling searchDeleted changes listCacheKey and re-fetches with includeDeleted=1.
  {
    let latestData = null;
    function DeletedToggleProbe() {
      latestData = useThreadListData({
        viewerId: "viewer-del",
        pageSnapKey: "snap-del",
        initialList: null,
        accountCount: 1,
        accountEmails: [LIVE],
        mailboxScopeEmails: [],
        folder: "inbox",
        activeFolder: null,
        debouncedSearch: "nora",
        searchScopeKey: "all",
        pauseState: { quietHours: [] },
        noneFetching: false,
        mailSurfaceRef: { current: null },
        reconcileSelection: () => {},
      });
      return null;
    }
    asked = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    root.render(React.createElement(DeletedToggleProbe));
    await sleep(150);
    const keyOff = latestData.listCacheKey;
    asked = [];
    latestData.setSearchDeleted(true);
    await sleep(150);
    const keyOn = latestData.listCacheKey;
    assert.notEqual(keyOff, keyOn, "listCacheKey distinguishes searchDeleted off vs on");
    assert.ok(
      asked.some((r) => r.q === "nora" && r.includeDeleted === true),
      "toggling searchDeleted triggers a fresh search with includeDeleted=1"
    );
    root.unmount();
    host.remove();
    pass("toggling Include deleted mail changes the client cache key and re-fetches");
  }

  // Mounting with a paused mailbox already stored in localStorage must NOT
  // fire an initial inbox fetch for that mailbox before effects flush, and
  // must NOT overwrite its live-read cut-off.
  {
    await sleep(200);
    const oldCut = Date.now() - 2 * 60 * 60_000;
    localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify({ quietHours: [], accounts: { [PAUSED]: { pausedUntil: LATER } } }));
    writeLiveReads({ [PAUSED]: oldCut });
    function RealPauseInbox() {
      const pause = useMailPause([PAUSED, LIVE]);
      useThreadListData({
        viewerId: "viewer-boot-pause",
        pageSnapKey: "snap-boot-pause",
        initialList: null,
        accountCount: 2,
        accountEmails: [PAUSED, LIVE],
        mailboxScopeEmails: [],
        folder: "inbox",
        activeFolder: null,
        debouncedSearch: "",
        searchScopeKey: "",
        pauseState: pause.state,
        noneFetching: pause.noneFetching,
        mailSurfaceRef: { current: null },
        reconcileSelection: () => {},
      });
      return null;
    }
    asked = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    root.render(React.createElement(RealPauseInbox));
    await sleep(200);
    assert.ok(asked.some((r) => r.account === LIVE), "boot mount still fetches the live mailbox");
    assert.ok(!asked.some((r) => r.account === PAUSED), "boot mount never fetches the paused mailbox on first render");
    assert.equal(readLastLiveReads()[PAUSED], oldCut, "boot mount preserves the paused mailbox cut-off");
    const liveNow = Date.now();
    noteLiveRead([PAUSED, LIVE], liveNow, { [PAUSED]: liveNow, [LIVE]: liveNow });
    assert.equal(readLastLiveReads()[PAUSED], oldCut, "noteLiveRead refuses to advance a paused mailbox");
    assert.equal(readLastLiveReads()[LIVE], liveNow, "noteLiveRead still advances a live mailbox");
    root.unmount();
    host.remove();
    localStorage.removeItem(MAIL_PAUSE_KEY);
    pass("booting with a stored pause never fetches the paused inbox or moves its cut-off");
  }

  // Moving a Sent thread to Inbox keeps the row in Sent (for non-Outlook
  // mailboxes) and inserts it into the cached Inbox list so a paused Inbox
  // shows it right away.
  {
    const sentRow = row("sent-copy-1");
    const viewer = "viewer-move-inbox";
    const inboxKey = mailListCacheKey("inbox", "");
    writeCachedList(viewer, inboxKey, { threads: [row("existing-inbox")], nextCursor: null, cachedAt: Date.now() });
    let actions = null;
    const removedKeys = [];
    const hiddenKeys = [];
    function MoveProbe() {
      actions = useMoveActions({
        activeFolder: null,
        dropMailUndo: () => {},
        folder: "sent",
        hideRemovedRows: (keys) => hiddenKeys.push(...keys),
        listCacheKey: mailListCacheKey("sent", ""),
        loadAbortRef: { current: null },
        noteLeftOpenFolder: () => {},
        openFolderName: null,
        pushMailUndo: () => "u1",
        removeThread: (k) => removedKeys.push(k),
        setThreads: () => {},
        threads: [sentRow],
        unhideRows: () => {},
        viewerId: viewer,
      });
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    root.render(React.createElement(MoveProbe));
    await sleep(50);
    await actions.moveToInbox({ account: PAUSED, threadId: "sent-copy-1" });
    assert.equal(removedKeys.length, 0, "moveToInbox from Sent leaves the Sent row in place");
    assert.equal(hiddenKeys.length, 0, "moveToInbox does not hide the row across lists");
    const cachedAfter = readCachedList(viewer, inboxKey);
    assert.ok(
      cachedAfter?.threads.some((t) => t.threadId === "sent-copy-1"),
      "moveToInbox inserts the thread into the cached Inbox list"
    );

    // Dragging onto the account's Inbox folder does the same without hiding.
    writeCachedList(viewer, inboxKey, { threads: [row("existing-inbox")], nextCursor: null, cachedAt: Date.now() });
    await actions.moveToFolder({ account: PAUSED, threadId: "sent-copy-1" }, "Inbox", false);
    assert.equal(removedKeys.length, 0, "moveToFolder to Inbox from Sent leaves the Sent row in place");
    assert.equal(hiddenKeys.length, 0, "moveToFolder to Inbox does not hide the row across lists");
    const cachedAfterDrop = readCachedList(viewer, inboxKey);
    assert.ok(
      cachedAfterDrop?.threads.some((t) => t.threadId === "sent-copy-1"),
      "moveToFolder to Inbox inserts the thread into the cached Inbox list"
    );
    root.unmount();
    host.remove();
    pass("moving a Sent thread to Inbox keeps it in Sent and updates the cached Inbox list");
  }
}

walk().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
