/**
 * The walks — see mounted-list-actions.test.mjs.
 *
 * Every fixture is invented. No line of them was in a real mailbox.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { toastSink } from "sonner";

import { setMailApiTransport } from "@/lib/mail/api";
import { invalidateConnectedMailAccountsCache } from "@/lib/mail/connected-accounts-cache";
import { archiveMailThread } from "@/lib/mail/inbox";
import { MailPage } from "@/components/mail/MailPage";
import { PURGE_UNDO_SECONDS } from "@/lib/mail/pending-purge";

import { waitFor } from "./mounted-dom.mjs";

/**
 * The drafts database, kept in a Map, as in mounted-composer-send.
 *
 * Node has no IndexedDB, and Edit as new stores its copy as a draft before
 * it opens the composer. Only the drafts database opens; every other name
 * fails to open, as all of them did before, so the thread cache behaves as
 * it does in the other mounted suites.
 */
const draftRows = new Map();
{
  const request = (result) => {
    const req = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const store = {
    get: (key) => request(draftRows.get(key) ?? undefined),
    getAll: () => request([...draftRows.values()]),
    put: (value) => request(draftRows.set(value.key, structuredClone(value))),
    delete: (key) => request(draftRows.delete(key)),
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

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "ulla@aavang.example";

/** Four conversations, newest first, so that the list order is known. */
const row = (threadId, subject, fromName, fromEmail, lastAt, text) => ({
  summary: {
    account: ACCOUNT,
    threadId,
    subject,
    fromName,
    fromEmail,
    // Shorter than the body, so the body on screen means the thread is open.
    snippet: text.slice(0, 12),
    lastAt,
    unread: false,
    messageCount: 1,
    tab: "other",
    externalParticipants: [{ name: fromName, email: fromEmail }],
  },
  message: {
    id: `${threadId}-m1`,
    fromName,
    fromEmail,
    toEmails: [ACCOUNT],
    ccEmails: [],
    sentAt: lastAt,
    bodyText: text,
    own: false,
    rfcMessageId: `<${threadId}-m1@example.test>`,
  },
});
const ROWS = [
  row("choir-1", "Choir practice moves to Thursday", "Merle Mikkelsen",
    "merle@sangkor.example", "2026-08-20T09:12:00.000Z",
    "The hall is being painted on Tuesday."),
  row("loan-1", "Your library loan is due back", "Byens Bibliotek",
    "noreply@bibliotek.example", "2026-08-19T15:40:00.000Z",
    "One item is due on Friday."),
  row("bike-1", "The bike shed key", "Otto Brink",
    "otto@gaarden.example", "2026-08-18T11:05:00.000Z",
    "The new key hangs by the door."),
  row("garden-1", "Seeds for the shared bed", "Asta Holm",
    "asta@haveklub.example", "2026-08-17T07:30:00.000Z",
    "I have beans and too many radishes."),
  // A second one from Merle, so that her row in the people view is a person
  // with two conversations and not one that opens its thread straight away.
  row("robes-1", "Choir robes for the autumn", "Merle Mikkelsen",
    "merle@sangkor.example", "2026-08-16T16:20:00.000Z",
    "The robes are back from the cleaner."),
  // A second one from Asta, so that she has a person menu of her own. A
  // person with one conversation gets that conversation's menu instead.
  row("seedlings-1", "Seedlings for the window boxes", "Asta Holm",
    "asta@haveklub.example", "2026-08-15T12:00:00.000Z",
    "The seedlings are ready to go out."),
];
const [CHOIR, LOAN, BIKE, GARDEN] = ROWS.map((r) => r.summary);

/**
 * The server, as far as these walks need one.
 *
 * It keeps which threads are out of the inbox, so a list fetched after an
 * archive does not hold the row, and one fetched after an Undo does. Every
 * POST is written down in `posts`.
 */
const server = {
  gone: new Set(),
  posts: [],
  /** The out-of-office replies the provider holds, one per mailbox. */
  autoReplies: [],
  /** Messages the provider holds to send later, and the ones it gave up on. */
  held: [],
  /** Conversations that arrive at the next list read, not before. */
  arriving: [],
  /** Conversations in Trash, which the Trash view lists. */
  trashed: new Set(),
  /** The folders the mailbox has. */
  folders: [],
  /** POST paths that answer with a server error, for walks of a failure. */
  failing: new Set(),
  /**
   * POST paths that run the app's own action, as the desktop app's router
   * does, for a walk with a provider faked behind it. A throw is a 500.
   */
  routes: new Map(),
  /** Threads the local copy holds out of the inbox, for those walks. */
  outOfInbox: () => new Set(),
  reset() {
    this.gone.clear();
    this.posts = [];
    this.autoReplies = [];
    this.held = [];
    this.arriving = [];
    this.trashed = new Set();
    this.folders = [{ account: ACCOUNT, name: "Receipts", count: 0 }];
    this.failing = new Set();
    this.routes = new Map();
    this.outOfInbox = () => new Set();
    // Older pages behind the first, for Load more: arrays of summaries.
    this.pages = [];
  },
  postsTo(path) {
    return this.posts.filter((p) => p.path === path).map((p) => p.body.threadId);
  },
};
const unknownPaths = new Set();
setMailApiTransport(async (path, init) => {
  const url = new URL(path, "http://localhost:3473");
  const p = url.pathname;
  const json = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  if (p === "/api/mail/autoreply" && init?.method === "POST") {
    const body = JSON.parse(init.body);
    server.posts.push({ path: p, body });
    server.autoReplies = [
      ...server.autoReplies.filter((a) => a.account !== body.account),
      body,
    ];
    return json({ autoReply: body });
  }
  if (p === "/api/mail/scheduled") {
    if (init?.method === "POST") {
      const body = JSON.parse(init.body);
      server.posts.push({ path: p, body });
      server.held = server.held.filter((h) => h.id !== body.id);
      return json({ ok: true });
    }
    return json({ messages: server.held });
  }
  if (init?.method === "POST" && server.failing.has(p)) {
    server.posts.push({ path: p, body: init.body ? JSON.parse(init.body) : {} });
    return new Response(JSON.stringify({ error: "The provider refused it" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (init?.method === "POST" && server.routes.has(p)) {
    const body = init.body ? JSON.parse(init.body) : {};
    server.posts.push({ path: p, body });
    try {
      await server.routes.get(p)(body);
      return json({ ok: true });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }
  if (init?.method === "POST") {
    const body = init.body ? JSON.parse(init.body) : {};
    server.posts.push({ path: p, body });
    // What leaves the inbox, and what comes back to it.
    const leaves = ["/api/mail/archive", "/api/mail/trash", "/api/mail/snooze",
      "/api/mail/junk", "/api/mail/folders/move"];
    const returns = ["/api/mail/unarchive", "/api/mail/untrash",
      "/api/mail/unsnooze", "/api/mail/not-junk", "/api/mail/folders/unmove"];
    if (leaves.includes(p)) server.gone.add(body.threadId);
    if (returns.includes(p)) server.gone.delete(body.threadId);
    if (p === "/api/mail/trash") server.trashed.add(body.threadId);
    if (p === "/api/mail/untrash" || p === "/api/mail/delete-forever")
      server.trashed.delete(body.threadId);
    if (p === "/api/mail/folders/move")
      return json({ folderName: body.folderName, movedOut: true });
    return json({ ok: true });
  }
  if (p === "/api/mail/threads" && url.searchParams.get("folder") === "trash")
    return json({
      threads: ROWS.map((r) => r.summary).filter((t) => server.trashed.has(t.threadId)),
      nextCursor: null,
    });
  if (p === "/api/mail/threads" && url.searchParams.get("cursor")) {
    const at = Number(url.searchParams.get("cursor").split(":")[1]);
    return json({
      threads: server.pages[at] ?? [],
      nextCursor: at + 1 < server.pages.length ? `page:${at + 1}` : null,
    });
  }
  if (p === "/api/mail/threads") {
    const outOfInbox = server.outOfInbox();
    if (server.pages.length) {
      return json({
        threads: [...server.arriving, ...ROWS.map((r) => r.summary)].filter((t) => !server.gone.has(t.threadId)),
        nextCursor: "page:0",
      });
    }
    return json({
      threads: [...server.arriving, ...ROWS.map((r) => r.summary)].filter(
        (t) => !server.gone.has(t.threadId) && !outOfInbox.has(t.threadId)
      ),
      nextCursor: null,
    });
  }
  if (p === "/api/mail/thread") {
    const found = ROWS.find((r) => r.summary.threadId === url.searchParams.get("id"));
    if (!found) return json({});
    return json({
      thread: {
        account: ACCOUNT,
        threadId: found.summary.threadId,
        subject: found.summary.subject,
        participants: ["You", found.summary.fromName],
        messages: [found.message],
        totalMessageCount: 1,
        hasOlder: false,
        hasNewer: false,
        reply: {
          inReplyTo: found.message.rfcMessageId,
          references: found.message.rfcMessageId,
          to: [found.summary.fromEmail],
          cc: [],
          allTo: [found.summary.fromEmail],
          allCc: [],
        },
      },
    });
  }
  if (p === "/api/mail/snoozed")
    return json(url.searchParams.get("countOnly") ? { count: 0 } : { threads: [] });
  if (p === "/api/mail/autoreply") return json({ autoReplies: server.autoReplies });
  if (p.startsWith("/api/mail/folders")) return json({ folders: server.folders });
  if (p === "/api/mail/contacts") return json({ contacts: [], sources: [] });
  if (p === "/api/mail/contact-lists") return json({ lists: [] });
  unknownPaths.add(p);
  return json({});
});

/** Every toast the page raises, newest last. */
let toasts = [];
toastSink.push = (t) => toasts.push(t);
const undoToasts = () => toasts.filter((t) => t.data?.action?.label);
/** The confirmations at the foot of the list (undo-slot). */
const listSlots = () => [...document.querySelectorAll("[data-undo-foot=list] [data-undo-slot]")];
/** The confirmations at the foot of the reader, with no list on screen. */
const readerSlots = () => [...document.querySelectorAll("[data-undo-foot=strip] [data-undo-slot]")];

const clickEl = (el, init = {}) => {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    el.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
    );
  }
};
/** A key, sent from the focused element as a browser does, and up to the window. */
const press = (key, init = {}) =>
  (document.activeElement || document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
  );
const undoKey = () => press("z", { metaKey: true, code: "KeyZ" });

const rowEl = (t) =>
  [...document.querySelectorAll("[data-thread-key]")].find((el) =>
    (el.textContent || "").includes(t.subject)
  );
const inList = (t) => Boolean(rowEl(t));
/** The body of the open thread is on screen. */
const reading = (i) => (document.body.textContent || "").includes(ROWS[i].message.bodyText);
/** The reader's or the selection's action, not the small one on a row. */
const paneAction = (name) =>
  [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") || b.getAttribute("title") || "").startsWith(`${name} (`)
  );

let root = null;
async function mount({ people = false, autoReplies = [], pages = [] } = {}) {
  root?.unmount();
  localStorage.clear();
  // Stacking is on by default since 2026-09-29; this walk sets it either way.
  localStorage.setItem("redd-plan-mail-view-mode", people ? "people" : "threads");
  sessionStorage.clear();
  server.reset();
  server.autoReplies = autoReplies;
  server.pages = pages;
  toasts = [];
  draftRows.clear();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root"));
  root.render(
    React.createElement(MailPage, {
      accounts: [ACCOUNT],
      viewerId: "list-actions-viewer",
      ownAddresses: [ACCOUNT],
    })
  );
  if (people) return sleep(700);
  await waitFor(() => ROWS.every((t) => inList(t.summary)));
  for (const t of ROWS) assert(inList(t.summary), `${t.summary.subject} is in the list`);
}
async function open(t) {
  clickEl(rowEl(t));
  await sleep(600);
}

/** Sync is one button; pausing is in the account tabs' menu now. */
async function pauseFromSyncAndResume() {
  await mount();
  const byLabel = (text) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || "") === text);
  const byText = (re) => [...document.querySelectorAll("button")].find((b) => re.test((b.textContent || "").trim()));
  assert(byLabel("Sync inbox") || byText(/^Sync$/), "Sync is there");
  assert(!byLabel("Pause receiving mail…"), "with no ▾ beside it: pausing is in the tabs' menu");
  assert(!byText(/^Pause inbox$/), "the title bar has no pause control of its own");
  localStorage.setItem("redd-plan-mail-pause", JSON.stringify({ pausedUntil: Date.now() + 3_600_000, quietHours: [] }));
  window.dispatchEvent(new Event("redd-plan-mail-pause-changed"));
  await sleep(200);
  const sync = byText(/^Paused · until /);
  assert(sync && /^Paused · until /.test(sync.closest("button").getAttribute("aria-label") || ""), "all paused at once, Sync says until when");
  assert(sync.closest("button").querySelector("[data-sync-paused]"), "with the pause mark");
  localStorage.setItem("redd-plan-mail-pause", JSON.stringify({ quietHours: [] }));
  window.dispatchEvent(new Event("redd-plan-mail-pause-changed"));
  await sleep(200);
  assert(byLabel("Sync inbox"), "resumed, Sync is plain again");
  assert(!byText(/^Sync$/).closest("button").querySelector("[data-sync-paused]"), "with no pause mark");
  pass("Sync is one button: no ▾, and says until when while all are paused");
}

/**
 * Load more under Unread only reads on until unread mail comes. A page of
 * read mail added rows the switch then hid, and a click did nothing anyone
 * could see (2026-10-27).
 */
async function loadMoreUnderUnreadOnly() {
  const old = (id, unread) => ({ ...row(id, `Old letter ${id}`, "Ida Old", "ida@old.example", `2026-01-0${id.slice(-1)}T09:00:00Z`, "An old letter").summary, unread });
  const unreadOnly = (on) => {
    if (on) localStorage.setItem("redd-plan-mail-unread-only", "1");
    else localStorage.removeItem("redd-plan-mail-unread-only");
    window.dispatchEvent(new Event("redd-plan-mail-unread-only-changed"));
  };
  const loadMore = () => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Load more");

  await mount({ pages: [[old("o1", false), old("o2", false)], [old("o3", true)]] });
  unreadOnly(true);
  await sleep(300);
  assert(loadMore(), "there is more to load");
  clickEl(loadMore());
  await waitFor(() => inList({ subject: "Old letter o3" }));
  assert(!inList({ subject: "Old letter o1" }), "the read ones stay hidden");
  assert(!loadMore(), "and with no more pages, no button");
  pass("under Unread only, one Load more reads past a page of read mail to the unread one");

  await mount({ pages: [[old("o1", false)], [old("o2", false)]] });
  unreadOnly(true);
  await sleep(300);
  clickEl(loadMore());
  await waitFor(() => (document.body.textContent || "").includes("No more unread mail came in the older pages."));
  pass("and when none comes, it says so instead of seeming to do nothing");
  unreadOnly(false);
}

/**
 * A refresh keeps what Load more brought. It read the first page again and
 * put only that in the list, about once a minute (2026-12-29).
 */
async function refreshKeepsLoadedRows() {
  const old = (id) => row(id, `Old letter ${id}`, "Ida Old", "ida@old.example", `2026-01-0${id.slice(-1)}T09:00:00Z`, "An old letter").summary;
  const loadMore = () => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Load more");
  // As the list reads again when the address book changed: quietly.
  const refresh = async () => {
    window.dispatchEvent(new CustomEvent("redd-mail-contacts-changed"));
    await sleep(600);
  };
  await mount({ pages: [[old("p8"), old("p7")], [old("p6")]] });
  // The button can come a moment after the rows.
  clickEl(await waitFor(loadMore));
  await waitFor(() => inList({ subject: "Old letter p7" }));
  const fresh = row("p9", "News of today", "Ida Old", "ida@old.example", "2026-12-01T09:00:00Z", "Just in").summary;
  server.arriving.push(fresh);
  await refresh();
  assert(inList(fresh), "the refresh brought the new mail");
  assert(inList({ subject: "Old letter p8" }) && inList({ subject: "Old letter p7" }), "and the older rows are still there");
  clickEl(await waitFor(loadMore));
  await waitFor(() => inList({ subject: "Old letter p6" }));
  assert(inList({ subject: "Old letter p6" }), "Load more goes on where it stopped");
  await refresh();
  assert(inList({ subject: "Old letter p6" }) && !loadMore(), "and the last page stays the last");
  pass("a refresh keeps the rows that Load more brought, and its place");
}

/** Escape puts the open thread away: nothing is open, and the resting picture comes. */
async function escapeClosesTheThread() {
  await mount();
  await open(CHOIR);
  assert(reading(0), "the thread is open");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(400);
  assert(!reading(0), "Escape put it away");
  assert(!document.querySelector(".mail-titlebar ~ * [aria-current=true][data-thread-key]"), "and no row is marked open");
  pass("Escape on an open thread puts it away");
}

async function archiveThenCommandZ() {
  await mount();
  await open(CHOIR);
  assert(reading(0), "the first thread is open");
  clickEl(paneAction("Archive"));
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/archive"), ["choir-1"]);
  assert(!inList(CHOIR), "the archived row has left the list");
  assert(reading(1), "the next row opened in its place");
  pass("Archive in the reader sends the request, and the next row opens");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/unarchive"), ["choir-1"]);
  assert(inList(CHOIR), "the row is back");
  pass("Command+Z asks the server to unarchive, and the row comes back");

  undoKey();
  await sleep(300);
  assert.equal(server.postsTo("/api/mail/unarchive").length, 1, "the stack was empty");
  pass("a second Command+Z has nothing left to undo");
}

async function deleteThenCommandZ() {
  await mount();
  await open(LOAN);
  clickEl(paneAction("Delete"));
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/trash"), ["loan-1"]);
  assert(!inList(LOAN));
  assert(reading(2), "the row after it opened");
  pass("Delete in the reader sends the thread to Trash, and the next row opens");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/untrash"), ["loan-1"]);
  assert(inList(LOAN));
  pass("Command+Z takes it out of Trash again");
}

async function toastUndoTakesBackItsOwn() {
  await mount();
  await open(CHOIR);
  clickEl(paneAction("Archive"));
  await sleep(600);
  const slots = listSlots;
  assert.equal(slots().length, 1, "the archive is confirmed at the foot of the list");
  assert.equal(slots()[0].textContent, `Archived${CHOIR.subject}Undo`, "it says what happened, then to what");
  assert.equal(undoToasts().length, 0, "and no toast at the foot of the window");
  pass("an archive is confirmed at the foot of the list, not in a toast");

  // The next row is open now: the loan.
  clickEl(paneAction("Archive"));
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/archive"), ["choir-1", "loan-1"]);
  assert.equal(slots().length, 1, "one stack in the list");
  assert.equal(slots()[0].textContent, `Archived${LOAN.subject}Undo`, "the newest on top, alone in words");
  assert.equal(slots()[0].querySelectorAll("[data-undo-slot-edge]").length, 1, "the one before peeks out behind it");
  pass("a second action stacks on the first, as the toasts did");

  slots()[0].dispatchEvent(new Event("pointerenter", { bubbles: false }));
  slots()[0].dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  await waitFor(() => slots()[0]?.querySelectorAll("[data-undo-card]").length === 2);
  const cards = [...slots()[0].querySelectorAll("[data-undo-card]")].map((c) => c.textContent);
  assert.deepEqual(cards, [`Archived${CHOIR.subject}Undo`, `Archived${LOAN.subject}Undo`], "the newest nearest the foot");
  pass("the pointer on the stack spreads it out, each with its own Undo");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/unarchive"), ["loan-1"]);
  assert(inList(LOAN) && !inList(CHOIR), "Command+Z took back the newest");
  assert.equal(slots()[0]?.querySelectorAll("[data-undo-card]").length, 1, "and it left the stack");
  assert(slots()[0].textContent.includes(CHOIR.subject), "the older one is on top now");
  assert.equal(undoToasts().length, 0, "with no toast to say so: the stack says it");
  pass("Command+Z takes back the newest, and the next is on top");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/unarchive"), ["loan-1", "choir-1"]);
  assert(inList(CHOIR));
  assert.equal(slots().length, 0, "the stack is gone");
  pass("and Command+Z again takes back the one before");
}

async function archiveWithTheListAway() {
  await mount();
  await open(CHOIR);
  // The thread's own toggle (Option+Command+T) puts the list away.
  press("†", { metaKey: true, altKey: true, code: "KeyT" });
  await sleep(700);
  assert(!document.querySelector("[data-list-expanded]"), "the list is put away");
  clickEl(paneAction("Archive"));
  await sleep(600);
  assert.equal(listSlots().length, 0, "nothing stands at the foot of a list that is put away");
  const pill = readerSlots()[0];
  assert(pill, "the confirmation is at the foot of the reader");
  assert(pill.textContent.includes(CHOIR.subject), `it names the conversation: ${pill.textContent}`);
  assert.equal(undoToasts().length, 0, "and not in a toast");
  clickEl(pill.querySelector("[data-undo-slot-button]"));
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/unarchive"), ["choir-1"]);
  assert.equal(readerSlots().length, 0, "Undo takes it away");
  pass("with the list put away, the confirmation and its Undo are at the foot of the reader");
}

async function arrowKeysWalkTheList() {
  await mount();
  press("ArrowDown");
  await sleep(600);
  assert(reading(0), "the first Down opens the top row");
  press("ArrowDown");
  await sleep(600);
  assert(reading(1), "the next Down opens the second");
  press("ArrowUp");
  await sleep(600);
  assert(reading(0), "Up goes back");
  press("ArrowUp");
  await sleep(300);
  assert(reading(0), "Up at the top stays there");
  pass("Down and Up open the next and the previous row");
}

/**
 * In Drafts the keys walk the drafts. They walked the inbox behind the list:
 * the drafts stayed put and inbox mail opened beside them, one further at
 * each press (reported 2026-10-04).
 */
async function arrowKeysWalkTheDrafts() {
  await mount();
  const draft = (key, subject, updatedAt) => ({
    key, updatedAt, attachments: [], kind: "compose", from: ACCOUNT, subject,
    body: "<p>Invented draft</p>", toList: [], ccList: [], bccList: [],
    showCc: false, showBcc: false, includeSignature: false,
  });
  draftRows.set("d-new", draft("d-new", "Hall booking for March", Date.now()));
  draftRows.set("d-old", draft("d-old", "Choir rota", Date.now() - 60_000));
  const tab = [...document.querySelectorAll("button, [role=tab]")].find((b) => (b.textContent || "").trim().startsWith("Drafts"));
  assert(tab, "there is a Drafts tab");
  clickEl(tab);
  await waitFor(() => document.querySelectorAll("[data-draft-key]").length === 2);
  const openDraft = () => document.querySelector("[data-draft-key][aria-current=true]")?.dataset.draftKey ?? null;
  document.body.focus();
  // A slow machine (the public Build) is still settling the tab after the
  // drafts show: let it settle, then wait for what the key does, not a
  // fixed time.
  await sleep(300);
  press("ArrowDown");
  await waitFor(() => openDraft() === "d-new").catch(() => {});
  assert.equal(openDraft(), "d-new", "the first Down opens the top draft");
  assert(!reading(0), "and no inbox mail");
  press("ArrowDown");
  await waitFor(() => openDraft() === "d-old").catch(() => {});
  assert.equal(openDraft(), "d-old", "the next Down opens the next draft, the caret not taken into the first");
  assert(!reading(0) && !reading(1), "still no inbox mail");
  press("ArrowUp");
  await waitFor(() => openDraft() === "d-new").catch(() => {});
  assert.equal(openDraft(), "d-new", "Up goes back");
  pass("Down and Up walk the drafts in Drafts");
  // Back to the inbox: the tab outlives a new mount, and the walks after
  // this one start from the inbox.
  const inbox = [...document.querySelectorAll("button, [role=tab]")].find((b) => /^(Inbox|All)\b/.test((b.textContent || "").trim()));
  if (inbox) clickEl(inbox);
  await sleep(300);
}

/** A hidden list comes out while a search is on, and goes away when it is cleared. */
async function aSearchShowsTheHiddenList() {
  await mount();
  const button = (start) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || "").startsWith(start));
  clickEl(button("New email"));
  await sleep(500);
  // The composer's toggle says which way the list is: "Focus mode" puts it
  // away, "Show mail list" brings it back.
  const listShown = () => Boolean(button("Focus mode"));
  const listHidden = () => Boolean(button("Show mail list"));
  assert(listShown(), "the composer is open, the list beside it");
  clickEl(button("Focus mode"));
  await sleep(300);
  assert(listHidden(), "the list is put away");
  const field = [...document.querySelectorAll("input")].find((i) => i.getAttribute("placeholder") === "Search all mail");
  assert(field, "the search field is there with the list away");
  typeInto(field, "invented");
  await sleep(300);
  assert(listShown(), "a search brings the list out");
  typeInto(field, "");
  await sleep(300);
  assert(listHidden(), "cleared, the list goes away again");
  typeInto(field, "invented");
  await sleep(300);
  assert(listShown(), "a second search brings it out again");
  clickEl(button("Focus mode"));
  await sleep(300);
  assert(listHidden(), "put away during a search, it stays away");
  typeInto(field, "");
  await sleep(300);
  assert(listHidden(), "and away once the search is cleared");
  pass("a search shows the hidden list until it is cleared");
}

async function rangeSelectionArchive() {
  await mount();
  await open(CHOIR);
  clickEl(rowEl(BIKE), { shiftKey: true });
  await sleep(400);
  assert(
    (document.body.textContent || "").includes("3 conversations selected"),
    "the selection pane counts three"
  );
  pass("a shift-click selects the range from the open row");

  clickEl(paneAction("Archive"));
  await sleep(700);
  assert.deepEqual(
    [...server.postsTo("/api/mail/archive")].sort(),
    ["bike-1", "choir-1", "loan-1"]
  );
  assert(!inList(CHOIR) && !inList(LOAN) && !inList(BIKE));
  assert(inList(GARDEN));
  assert(reading(3), "the row after the range opened");
  assert.equal(listSlots().length, 1, "one confirmation for the whole selection, at the foot of the list");
  assert.equal(undoToasts().length, 0, "and no toast");
  pass("Archive on the selection sends one request per thread, then opens the row after it");

  undoKey();
  await sleep(700);
  assert.deepEqual(
    [...server.postsTo("/api/mail/unarchive")].sort(),
    ["bike-1", "choir-1", "loan-1"]
  );
  assert(inList(CHOIR) && inList(LOAN) && inList(BIKE));
  pass("one Command+Z brings the whole selection back");
}

const personEl = (name) =>
  [...document.querySelectorAll("[data-person-key]")].find((el) =>
    (el.textContent || "").includes(name)
  );

/**
 * A person's threads, in the reader: the Down key lands on the top person
 * (Merle), and with several threads that is the list of them. A click on
 * the row is a stack now, unfolding in the list (person-stack.tsx).
 */
async function openPersonPane() {
  press("ArrowDown");
  await sleep(600);
}

async function archiveAPersonThenCommandZ() {
  await mount({ people: true });
  assert(personEl("Merle Mikkelsen"), "Merle has a row in the people view");
  await openPersonPane();
  const archiveAll = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("title") || "").startsWith(
      "Archive all 2 conversations with Merle Mikkelsen"
    )
  );
  assert(archiveAll, "the person pane offers to archive both conversations");
  clickEl(archiveAll);
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/archive")].sort(), ["choir-1", "robes-1"]);
  assert(!personEl("Merle Mikkelsen"), "her row has left the list");
  assert(personEl("Otto Brink"), "the others stay");
  assert.equal(listSlots().length, 1, "one confirmation for both, at the foot of the list");
  assert.equal(listSlots()[0].textContent, "ArchivedMerle Mikkelsen stack (2)Undo", "it names her stack");
  assert.equal(undoToasts().length, 0, "and no toast");
  pass("Archive all in the person pane archives each of that person's threads");

  // Command+Z, not the toast: the toast's Undo worked, but nothing was put
  // on the stack, so Command+Z did nothing here.
  undoKey();
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/unarchive")].sort(), ["choir-1", "robes-1"]);
  assert(personEl("Merle Mikkelsen"), "her row is back");
  pass("one Command+Z brings them all back");
}

/** The archive key over a whole person archives every thread with them. */
async function archiveKeyOnAPerson() {
  await mount({ people: true });
  await openPersonPane();
  assert(
    [...document.querySelectorAll("button")].some((b) =>
      (b.getAttribute("title") || "").startsWith("Archive all 2 conversations with Merle Mikkelsen")
    ),
    "Merle's pane is open"
  );
  press("a", { metaKey: true, shiftKey: true, code: "KeyA" });
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/archive")].sort(), ["choir-1", "robes-1"]);
  pass("Command+Shift+A over a person archives every thread with them");

  // The way a reader gets there: a click unfolds the stack and opens the
  // newest, a second click folds it and leaves the person's pane.
  await mount({ people: true });
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(600);
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(600);
  const paneShown = [...document.querySelectorAll("button")].some((b) =>
    (b.getAttribute("title") || "").startsWith("Archive all 2 conversations with Merle Mikkelsen")
  );
  assert(paneShown, "folded, her row opens her pane, not the newest thread");
  press("a", { metaKey: true, shiftKey: true, code: "KeyA" });
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/archive")].sort(), ["choir-1", "robes-1"]);
  pass("folded by a click, the stack is the person: the archive key takes all their threads");
}

/** The reply over the thread is put away to a bar, and comes back whole. */
async function replyCardMinimises() {
  await mount();
  await open(CHOIR);
  const replyButton = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Reply");
  assert(replyButton, "the reply tray has Reply");
  clickEl(replyButton);
  await sleep(500);
  const away = document.querySelector('button[aria-label="Put this away"]');
  assert(away, "the reply card has a button to put it away");
  clickEl(away);
  await sleep(300);
  const bar = [...document.querySelectorAll("button")].find((b) => /^Reply to /.test((b.textContent || "").trim()));
  assert(bar, "put away, it is a bar naming who the reply is to");
  clickEl(bar);
  await sleep(300);
  assert(
    ![...document.querySelectorAll("button")].some((b) => /^Reply to /.test((b.textContent || "").trim())),
    "a press on the bar brings the card back"
  );
  pass("the reply card puts itself away to a bar, and a press brings it back");
}

async function commandNOpensANewMessage() {
  await mount();
  const sendButton = () =>
    [...document.querySelectorAll("button")].find((b) =>
      (b.getAttribute("title") || "").startsWith("Send (")
    );
  assert(!sendButton(), "no composer before the key");
  press("n", { metaKey: true, code: "KeyN" });
  await sleep(600);
  await sleep(600);
  assert(sendButton(), "a composer with a Send button is open");
  pass("Command+N opens a new message");
}

/** An out-of-office that is on, with no end date. */
const AWAY = {
  account: ACCOUNT,
  provider: "gmail",
  subjectSupported: true,
  enabled: true,
  subject: "Away",
  bodyHtml: "<p>Back on Monday.</p>",
  restrictToContacts: false,
  startTime: null,
  endTime: null,
  needsReconnect: false,
};

async function autoReplyLineAndManage() {
  await mount({ autoReplies: [AWAY] });
  const pill = () => document.querySelector("[data-auto-reply-pill]");
  assert(!pill(), "not read yet: the read waits");
  await waitFor(() => Boolean(pill()));
  assert.equal(pill().textContent.trim(), "Auto-reply on", "the title bar says it is on (no end date)");
  pass("the auto-reply is read after its pause, and a pill in the title bar says it is on");

  clickEl(pill());
  await sleep(500);
  // In the dialog: the title bar has a switch of its own (Stacks).
  const toggle = document.querySelector("[role=dialog] [role=switch],[role=dialog] input[type=checkbox]");
  assert(toggle, "the dialog is open, with its switch");
  pass("a click on the pill opens the auto-reply dialog");

  toggle.click();
  await sleep(300);
  // Nothing is written until Save.
  assert.equal(server.posts.filter((x) => x.path === "/api/mail/autoreply").length, 0, "nothing saved before Save");
  const saveButton = [...document.querySelectorAll("[role=dialog] button")].find((x) => (x.textContent || "").trim() === "Save");
  assert(saveButton, "the dialog has a Save button");
  saveButton.click();
  await sleep(900);
  const saved = server.posts.filter((x) => x.path === "/api/mail/autoreply");
  assert.equal(saved.length, 1, "the dialog saved once");
  assert.equal(saved[0].body.enabled, false);
  assert(!pill(), "the pill went with it");
  pass("a save in the dialog reaches the page: the pill goes when the reply is off");
}

async function commandClickSelection() {
  await mount();
  await open(CHOIR);
  const says = (n) => (document.body.textContent || "").includes(`${n} conversations selected`);
  clickEl(rowEl(BIKE), { metaKey: true });
  await sleep(300);
  assert(says(2), "the open row and the clicked one");
  clickEl(rowEl(GARDEN), { metaKey: true });
  await sleep(300);
  assert(says(3), "a second Command-click adds one");
  clickEl(rowEl(BIKE), { metaKey: true });
  await sleep(300);
  assert(says(2) && !says(3), "a Command-click on a selected row takes it out");
  pass("Command-click adds a row to the selection, and takes it out again");

  press("Escape");
  await sleep(400);
  assert(!says(2), "the selection is gone");
  assert(reading(0), "and the open thread is still open under it");
  pass("Escape clears the selection and leaves the open thread");

  clickEl(rowEl(LOAN), { metaKey: true });
  await sleep(300);
  assert(says(2));
  press("Backspace");
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/trash")].sort(), ["choir-1", "loan-1"]);
  assert(!inList(CHOIR) && !inList(LOAN));
  assert(reading(2), "the row after the selection opened");
  pass("Backspace deletes the selection and opens the row after it");
}

/**
 * The selection pane has Snooze beside Archive and Delete, and the snooze
 * key opens its times there too. A friend could not snooze several at once:
 * only the right-click menu did it (2026-10-17).
 */
/**
 * Snoozing the last conversations in the inbox leaves nothing open. One at a
 * time, each chose another that was leaving too, so a snoozed one stayed open
 * beside the empty list (reported 2026-10-28).
 */
async function snoozeEveryRowLeavesNothingOpen() {
  await mount();
  await open(CHOIR);
  for (const t of [LOAN, BIKE, GARDEN]) clickEl(rowEl(t), { metaKey: true });
  await sleep(300);
  clickEl(paneAction("Snooze"));
  await sleep(500);
  const tomorrow = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow"));
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(900);
  assert(![CHOIR, LOAN, BIKE, GARDEN].some(inList), "every row left the list");
  assert(![0, 1, 2, 3].some(reading), "and no snoozed conversation is open");
  pass("snoozing every row in the inbox leaves nothing open");
}

/**
 * Snoozing a selection opens the row after it, as Archive does. Before,
 * the pane went back to the conversation open before the rows were
 * picked, even with the list empty (reported 2026-11-03).
 */
async function snoozeSelectionOpensTheRowAfter() {
  await mount();
  await open(CHOIR);
  for (const t of [LOAN, BIKE]) clickEl(rowEl(t), { metaKey: true });
  clickEl(rowEl(CHOIR), { metaKey: true });
  await sleep(300);
  assert((document.body.textContent || "").includes("2 conversations selected"), "two picked, not the open one");
  clickEl(paneAction("Snooze"));
  await sleep(500);
  const tomorrow = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow"));
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(900);
  assert(!inList(LOAN) && !inList(BIKE), "the picked rows left");
  assert(!reading(0), "the conversation open before is not shown again");
  assert(reading(3), "the row after the selection opened");
  pass("snoozing a selection opens the row after it, not the one open before");
}

/**
 * Snoozing a whole stack from its menu, with one of its conversations open,
 * leaves none of them open. One at a time, each chose the next in the same
 * stack, which was leaving too (reported 2026-10-28).
 */
async function snoozeAStackLeavesNoneOfItOpen() {
  await mount({ people: true });
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(600);
  assert(reading(0), "a click on her stack opens her newest conversation");
  personEl("Merle Mikkelsen").dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
  );
  await sleep(300);
  const snooze = [...document.querySelectorAll("[role=menuitem], button")].find((b) =>
    (b.textContent || "").trim().startsWith("Snooze")
  );
  assert(snooze, "her menu has Snooze");
  clickEl(snooze);
  await sleep(400);
  const tomorrow = [...document.querySelectorAll("button, [role=menuitem]")].find((b) =>
    (b.textContent || "").includes("Tomorrow")
  );
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(900);
  assert.deepEqual(postsOf("/api/mail/snooze").map((p) => p.body.threadId).sort(), ["choir-1", "robes-1"]);
  assert(!personEl("Merle Mikkelsen"), "her stack left the list");
  assert(!reading(0) && !reading(4), "and neither of her conversations is open");
  pass("snoozing a stack with one of its conversations open leaves none of them open");
}

async function selectionPaneSnooze() {
  await mount();
  await open(CHOIR);
  clickEl(rowEl(BIKE), { metaKey: true });
  await sleep(300);
  const button = paneAction("Snooze");
  assert(button, "the selection pane has a Snooze button");
  clickEl(button);
  await sleep(500);
  const tomorrow = () =>
    [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow"));
  assert(tomorrow(), "the snooze times are up");
  const before = postsOf("/api/mail/snooze").length;
  clickEl(tomorrow());
  await sleep(700);
  const snoozed = postsOf("/api/mail/snooze").slice(before).map((p) => p.body.threadId).sort();
  assert.deepEqual(snoozed, ["bike-1", "choir-1"]);
  assert(!inList(CHOIR) && !inList(BIKE), "both left the list");
  assert(!(document.body.textContent || "").includes("conversations selected"), "the selection is gone");
  // The next one open is one that stayed. One at a time, each chose another
  // that was leaving too (reported 2026-10-28).
  pass("Snooze in the selection pane snoozes every selected conversation");

  // One confirmation for both, and one Undo. Each had its own before, so
  // the last covered the first and Command+Z took back one at a time.
  assert.equal(listSlots().length, 1, "one confirmation at the foot of the list");
  assert(/^Snoozed until .+2 conversationsUndo$/.test(listSlots()[0].textContent), listSlots()[0].textContent);
  assert.equal(undoToasts().length, 0, "and no toast");
  undoKey();
  await sleep(700);
  assert.deepEqual(postsOf("/api/mail/unsnooze").map((p) => p.body.threadId).sort(), ["bike-1", "choir-1"]);
  assert(inList(CHOIR) && inList(BIKE), "both are back");
  pass("snoozing a selection is one confirmation, and one Command+Z brings all of it back");

  await mount();
  await open(CHOIR);
  clickEl(rowEl(LOAN), { metaKey: true });
  await sleep(300);
  press("k", { metaKey: true, code: "KeyK" });
  await sleep(500);
  assert(tomorrow(), "the snooze key opens the times");
  const from = postsOf("/api/mail/snooze").length;
  clickEl(tomorrow());
  await sleep(700);
  const keyed = postsOf("/api/mail/snooze").slice(from).map((p) => p.body.threadId).sort();
  assert.deepEqual(keyed, ["choir-1", "loan-1"]);
  pass("the snooze key snoozes the whole selection");
}

/**
 * A right-click on a selected row acts on the whole selection; on a row
 * outside it, on that row alone.
 */
async function rightClickSelection() {
  await mount();
  await open(CHOIR);
  clickEl(rowEl(BIKE), { metaKey: true });
  await sleep(300);
  const rightClick = async (el) => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    await sleep(300);
    return [...document.querySelectorAll("[role=menuitem]")].map((b) => (b.textContent || "").trim());
  };
  const items = await rightClick(rowEl(BIKE));
  assert(items.includes("Archive all 2") && items.includes("Delete all 2"), items.join(","));
  assert(items.includes("Snooze all 2…") && items.includes("Pin to the top"), items.join(","));
  pass("a right-click on a selected row offers the selection's menu, and each line says it takes all");

  // Snooze all: the times come up, and the one picked snoozes both.
  const before = postsOf("/api/mail/snooze").length;
  clickEl([...document.querySelectorAll("[role=menuitem]")].find((b) => (b.textContent || "").trim() === "Snooze all 2…"));
  await sleep(500);
  const tomorrow = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow"));
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(700);
  const snoozed = postsOf("/api/mail/snooze").slice(before).map((p) => p.body.threadId).sort();
  assert.deepEqual(snoozed, ["bike-1", "choir-1"]);
  pass("Snooze all snoozes every selected conversation");

  // Back, and selected again, for Archive all.
  await mount();
  await open(CHOIR);
  clickEl(rowEl(BIKE), { metaKey: true });
  await sleep(300);
  await rightClick(rowEl(BIKE));
  const archiveAll = [...document.querySelectorAll("[role=menuitem]")].find((b) => (b.textContent || "").trim() === "Archive all 2");
  clickEl(archiveAll);
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/archive")].sort(), ["bike-1", "choir-1"]);
  assert(!inList(CHOIR) && !inList(BIKE), "both left the list");
  pass("and Archive all archives every selected conversation");

  // Outside a selection, a row's own menu, about that row.
  const own = await rightClick(rowEl(GARDEN));
  assert(!own.some((i) => /all \d/.test(i)), own.join(","));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await sleep(200);
  pass("a right-click on a row outside the selection is about that row");
}

/** A reply the provider could not send, waiting in the Outbox. */
const FAILED = {
  id: "held-1",
  sendAt: "2026-08-21T08:00:00.000Z",
  account: ACCOUNT,
  threadId: "choir-1",
  toName: "Merle Mikkelsen",
  subject: "Re: Choir practice moves to Thursday",
  bodyText: "Thursday suits me.",
  to: ["merle@sangkor.example"],
  cc: [],
  status: "failed",
  error: "The server refused the message",
};

async function outboxTryAgain() {
  server.held = [];
  await mount();
  server.held = [FAILED];
  // The Outbox is read on mount and when the window gets focus.
  window.dispatchEvent(new window.Event("focus"));
  await sleep(500);
  const text = () => document.body.textContent || "";
  // The Outbox is a place in the folder rail while it holds anything.
  assert(buttonNamed("Scheduled"), "the rail shows Scheduled while it holds a message");
  clickEl(buttonNamed("Scheduled"));
  await sleep(400);
  assert(text().includes("Scheduled · 1"), "Scheduled shows the held message");
  assert(!inList(CHOIR), "and none of the inbox");
  const again = [...document.querySelectorAll("[role=button]")].find(
    (el) => (el.textContent || "").trim() === "Try again"
  );
  assert(again, "a failed message offers Try again");
  clickEl(again);
  await sleep(500);
  const sent = server.posts.filter((x) => x.path === "/api/mail/scheduled");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { account: ACCOUNT, id: "held-1", action: "sendNow" });
  assert(!text().includes("Scheduled ·"), "Scheduled is read again, and is empty");
  assert(!buttonNamed("Scheduled"), "empty, it leaves the rail");
  pass("Scheduled is in the rail while it holds a message; Try again sends it, and it goes");
}

/** A right-click on an Outbox row gives the app's menu, not the browser's. */
async function outboxRowMenu() {
  const WAITING = { ...FAILED, id: "held-3", status: "waiting", error: undefined, subject: "The rota for May" };
  server.held = [];
  await mount();
  server.held = [WAITING];
  window.dispatchEvent(new window.Event("focus"));
  await sleep(500);
  clickEl(buttonNamed("Scheduled"));
  await sleep(400);
  const row = () => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("The rota for May"));
  const openMenu = async () => {
    const el = row();
    assert(el, "the Outbox row is there");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 });
    el.dispatchEvent(event);
    assert(event.defaultPrevented, "the browser's own menu does not open");
    await sleep(300);
    return [...document.querySelectorAll("[role=menuitem]")].map((b) => (b.textContent || "").trim());
  };
  const items = await openMenu();
  assert.deepEqual(items, ["Open", "Send now", "Cancel"], items.join(","));
  const cancel = [...document.querySelectorAll("[role=menuitem]")].find((b) => (b.textContent || "").trim() === "Cancel");
  clickEl(cancel);
  await sleep(500);
  const posted = server.posts.filter((x) => x.path === "/api/mail/scheduled").at(-1);
  assert.deepEqual(posted?.body, { account: ACCOUNT, id: "held-3", action: "cancel" });
  assert(!document.querySelector("[role=menu]"), "the menu closes");

  // A message the server has and cannot give back: Open, and the reason.
  server.held = [{ ...WAITING, id: "held-4", cancellable: false }];
  window.dispatchEvent(new window.Event("focus"));
  await sleep(500);
  // Emptied by the cancel, the Outbox view went back to the inbox.
  if (buttonNamed("Scheduled")) clickEl(buttonNamed("Scheduled"));
  await sleep(400);
  const kept = await openMenu();
  assert.deepEqual(kept, ["Open"], kept.join(","));
  assert((document.querySelector("[role=menu]")?.textContent || "").includes("cannot be cancelled"));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await sleep(200);
  server.held = [];
  pass("a right-click on an Outbox row gives Open, Send now, and Cancel, or says it cannot be cancelled");
}

async function syncSaysWhatArrived() {
  await mount();
  const NEW = {
    ...GARDEN,
    threadId: "kettle-1",
    subject: "The kettle in the hall",
    lastAt: "2026-08-21T10:00:00.000Z",
  };
  server.arriving = [NEW];
  const sync = [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === "Sync inbox"
  );
  assert(sync, "the Sync button is there");
  clickEl(sync);
  await sleep(700);
  assert(inList(NEW), "the new conversation is in the list");
  pass("Sync reads the list again, and the new conversation arrives");
  // The count was taken from the rows before the page drew the new ones, so
  // it was always zero and this toast never showed.
  assert(
    toasts.some((x) => x.kind === "success" && x.message === "1 new message"),
    "the page says one came in"
  );
  pass("and says how many came in");
}

async function windowKeys() {
  await mount();
  press("f", { metaKey: true, altKey: true, code: "KeyF" });
  await sleep(200);
  assert.equal(document.activeElement?.tagName, "INPUT", "the search field has the focus");
  document.activeElement.blur();
  pass("Option+Command+F puts the focus in the search field");

  const pressed = () =>
    document.querySelector("[data-list-expanded]")?.getAttribute("data-list-expanded");
  assert.equal(pressed(), "false");
  press("l", { metaKey: true, altKey: true, code: "KeyL" });
  await sleep(500);
  assert.equal(pressed(), "true", "the list takes the pane");
  press("l", { metaKey: true, altKey: true, code: "KeyL" });
  await sleep(500);
  assert.equal(pressed(), "false", "and gives it back");
  pass("Option+Command+L expands the list and gives the pane back");

  await mount({ people: true });
  press("ArrowDown");
  await sleep(600);
  const openPerson = () =>
    [...document.querySelectorAll("button")].find((b) =>
      (b.getAttribute("title") || "").startsWith("Archive all 2 conversations with Merle")
    );
  assert(openPerson(), "the first Down opens the top person, Merle");
  press("ArrowDown");
  await sleep(600);
  assert(!openPerson(), "the next Down leaves her for the next person");
  press("ArrowUp");
  await sleep(600);
  assert(openPerson(), "Up comes back to her");
  pass("Down and Up walk the people in the people view");
}

const sendButton = () =>
  [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("title") || "").startsWith("Send (")
  );

async function editAsNewFromTheRowMenu() {
  await mount();
  rowEl(CHOIR).dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
  );
  await sleep(300);
  const item = [...document.querySelectorAll("[role=menuitem]")].find(
    (b) => (b.textContent || "").trim() === "Edit as new"
  );
  assert(item, "the row menu offers Edit as new");
  clickEl(item);
  await sleep(900);
  const drafts = [...draftRows.values()];
  assert.equal(drafts.length, 1, "one draft was stored");
  assert.equal(drafts[0].kind, "compose");
  assert.equal(drafts[0].subject, CHOIR.subject);
  assert.deepEqual(drafts[0].toList, [], "nobody in To");
  assert(drafts[0].body.includes("The hall is being painted"), drafts[0].body);
  assert(sendButton(), "a composer is open on it");
  pass("Edit as new stores a copy with no recipients and opens a composer on it");
}

async function forwardFromAChatPopout() {
  await mount();
  const request = JSON.stringify({
    account: ACCOUNT,
    threadId: "bike-1",
    messageId: "bike-1-m1",
    at: Date.now(),
  });
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "redd-plan-mail-forward-request",
      newValue: request,
    })
  );
  await sleep(1200);
  assert(reading(2), "the thread the pop-out named is open");
  // A forward's subject is the field's placeholder until it is changed.
  const fields = [...document.querySelectorAll("input, textarea")].map(
    (f) => f.getAttribute("placeholder") || ""
  );
  assert(
    fields.includes(`Fwd: ${BIKE.subject}`),
    `a forward is being written: ${JSON.stringify(fields)}`
  );
  pass("A forward asked for from a chat pop-out opens the thread and a forward");
}

async function editAsNewFromAChatPopout() {
  await mount();
  window.dispatchEvent(
    new window.StorageEvent("storage", {
      key: "redd-plan-mail-edit-as-new-request",
      newValue: JSON.stringify({
        account: ACCOUNT,
        threadId: "bike-1",
        messageId: "bike-1-m1",
        at: Date.now(),
      }),
    })
  );
  await sleep(900);
  const drafts = [...draftRows.values()];
  assert.equal(drafts.length, 1, "one draft was stored");
  assert.equal(drafts[0].subject, BIKE.subject, "a copy of the message named");
  assert(sendButton(), "a composer is open on it");
  pass("Edit as new asked for from a chat pop-out opens a composer on a copy");
}

const typeInto = (el, value) => {
  const proto =
    el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
};
const personOrder = () =>
  [...document.querySelectorAll("[data-person-key]")].map((el) =>
    ROWS.map((r) => r.summary.fromName).find((n) => (el.textContent || "").includes(n))
  );
const personMenu = async (name) => {
  personEl(name).dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
  );
  await sleep(300);
};
const menuItem = (label) =>
  [...document.querySelectorAll("[role=menuitem]")].find(
    (b) => (b.textContent || "").trim() === label
  );

async function personMenuAndSearch() {
  await mount({ people: true });
  assert.notEqual(personOrder()[0], "Asta Holm", "Asta is not first to begin with");
  await personMenu("Asta Holm");
  assert(menuItem("Pin to the top"), "the person menu offers a pin");
  clickEl(menuItem("Pin to the top"));
  await sleep(500);
  assert.equal(personOrder()[0], "Asta Holm", "Asta moved to the top");
  // Above the day headings, not only first under them.
  const heading = [...document.querySelectorAll("p")].find(
    (el) => (el.textContent || "").trim() === "Earlier"
  );
  assert(heading, "the rest stand under a day heading");
  assert(
    personEl("Asta Holm").compareDocumentPosition(heading) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
    "the pinned person stands above the day headings"
  );
  assert(toasts.some((x) => x.message === "Asta Holm pinned to the top"));
  // Under the same Pinned heading as pinned threads.
  const pinnedHeading = () =>
    [...document.querySelectorAll("p")].find(
      (el) => (el.textContent || "").trim() === "Pinned"
    );
  assert(pinnedHeading(), "pinned people have a Pinned heading");
  assert(
    pinnedHeading().compareDocumentPosition(personEl("Asta Holm")) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
    "and the pinned person stands under it"
  );
  await personMenu("Asta Holm");
  clickEl(menuItem("Unpin"));
  await sleep(500);
  assert.notEqual(personOrder()[0], "Asta Holm", "and back among the rest");
  assert(!pinnedHeading(), "with nobody pinned, the heading goes");
  pass("the person menu pins a person to the top, and unpins");

  await personMenu("Asta Holm");
  // A pile's line says it takes all of them, with the number.
  const snoozeAll = [...document.querySelectorAll("[role=menuitem]")].find((b) => /^Snooze all \d+…$/.test((b.textContent || "").trim()));
  assert(snoozeAll, "the person menu says Snooze all, with the number");
  clickEl(snoozeAll);
  await sleep(500);
  assert(
    (document.body.textContent || "").includes("Tomorrow"),
    "the snooze times are up"
  );
  // The picker hangs from a one-pixel anchor where the menu was.
  const anchors = () => document.querySelectorAll("span.fixed.h-px.w-px").length;
  assert.equal(anchors(), 1, "the times hang from the menu's place");
  press("Escape");
  await sleep(300);
  assert(!(document.body.textContent || "").includes("Tomorrow"), "Escape closes them");
  assert.equal(anchors(), 0, "and the picker is gone, not only hidden");
  pass("Snooze all in the person menu opens the snooze times, and Escape takes them away");

  // And a time picked snoozes every conversation with them, not the newest.
  const snoozesBefore = postsOf("/api/mail/snooze").length;
  await personMenu("Asta Holm");
  const many = Number(
    ((document.querySelector("[role=menu]")?.textContent || "").match(/Snooze all (\d+)…/) || [])[1]
  );
  clickEl([...document.querySelectorAll("[role=menuitem]")].find((b) => /^Snooze all/.test((b.textContent || "").trim())));
  await sleep(500);
  clickEl([...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow")));
  await sleep(700);
  const pileSnoozed = new Set(postsOf("/api/mail/snooze").slice(snoozesBefore).map((p) => p.body.threadId));
  assert(many >= 2 && pileSnoozed.size === many, `${pileSnoozed.size} of ${many} snoozed`);
  pass("Snooze all on a person snoozes every conversation with them");

  const field = [...document.querySelectorAll("input")].find(
    (i) => i.getAttribute("placeholder") === "Search all mail"
  );
  typeInto(field, "bibliotek");
  await sleep(200);
  assert.deepEqual(personOrder(), ["Byens Bibliotek"], "only the person the words find");
  pass("a search in the people view keeps only the people it finds");
}

const buttonNamed = (name) =>
  [...document.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") || b.getAttribute("title") || "") === name
  );
const buttonWithText = (text, root = document) =>
  [...root.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === text);
const postsOf = (path) => server.posts.filter((x) => x.path === path);

async function readAndUnread() {
  await mount();
  await open(CHOIR);
  press("u", { metaKey: true, code: "KeyU" });
  await sleep(500);
  assert.deepEqual(server.postsTo("/api/mail/unread"), ["choir-1"]);
  press("u", { metaKey: true, code: "KeyU" });
  await sleep(500);
  assert.deepEqual(server.postsTo("/api/mail/read"), ["choir-1"]);
  pass("Command+U marks the open thread unread, and read again");
}

async function pinTheOpenThread() {
  await mount();
  await open(LOAN);
  const first = () =>
    ROWS.find((r) =>
      (document.querySelector("[data-thread-key]")?.textContent || "").includes(r.summary.subject)
    )?.summary.threadId;
  assert.equal(first(), "choir-1");
  press("i", { metaKey: true, shiftKey: true, code: "KeyI" });
  await sleep(500);
  assert.equal(first(), "loan-1", "the pinned thread stands first");
  assert(toasts.some((x) => x.message === "Pinned"));
  press("i", { metaKey: true, shiftKey: true, code: "KeyI" });
  await sleep(500);
  assert.equal(first(), "choir-1", "and goes back to its place");
  pass("Shift+Command+I pins the open thread to the top, and unpins it");
}

async function snoozeThenCommandZ() {
  await mount();
  await open(BIKE);
  press("k", { metaKey: true, code: "KeyK" });
  await sleep(500);
  const tomorrow = buttonWithText("Tomorrow") ??
    [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Tomorrow"));
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(700);
  const sent = postsOf("/api/mail/snooze");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.threadId, "bike-1");
  assert(Date.parse(sent[0].body.until) > Date.now(), "a time in the future");
  assert(!inList(BIKE), "the row has left the inbox");
  assert(reading(3), "the next row opened");
  pass("Command+K and Tomorrow snooze the open thread, and the next row opens");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/unsnooze"), ["bike-1"]);
  assert(inList(BIKE));
  pass("Command+Z wakes it again");
}

async function moveToFolderAndJunk() {
  await mount();
  await open(GARDEN);
  press("m", { metaKey: true, shiftKey: true, code: "KeyM" });
  await sleep(500);
  const menu = document.querySelector("[data-mail-move-menu]");
  assert(menu, "the move menu is up");
  const receipts = [...menu.querySelectorAll("button")].find((b) =>
    (b.textContent || "").includes("Receipts")
  );
  assert(receipts, "it offers the mailbox's folder");
  clickEl(receipts);
  await sleep(700);
  const moved = postsOf("/api/mail/folders/move");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].body.threadId, "garden-1");
  assert.equal(moved[0].body.folderName, "Receipts");
  assert(!inList(GARDEN), "the row has left the inbox");
  pass("Shift+Command+M moves the open thread to a folder");

  undoKey();
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/folders/unmove"), ["garden-1"]);
  assert(inList(GARDEN));
  pass("Command+Z moves it back");

  await open(LOAN);
  press("m", { metaKey: true, shiftKey: true, code: "KeyM" });
  await sleep(500);
  const junk = [...document.querySelector("[data-mail-move-menu]").querySelectorAll("button")].find(
    (b) => (b.textContent || "").trim() === "Junk"
  );
  assert(junk, "the move menu offers Junk");
  clickEl(junk);
  await sleep(700);
  assert.deepEqual(server.postsTo("/api/mail/junk"), ["loan-1"]);
  assert(!inList(LOAN));
  pass("Junk in the move menu files the thread as junk");
}

/*
  A conversation's card in a person's pane answers a right-click with the
  list row's menu, not the browser's text menu. Snooze… there opens the
  snooze times, and a time snoozes that conversation.
*/
/** A person with several threads is a stack that opens in the list. */
async function stacksOpenInTheList() {
  await mount({ people: true });
  const rows = () => [...document.querySelectorAll("[data-stack-thread]")];
  const marked = () => rows().filter((r) => /mail-row-selected/.test(r.className));
  assert.equal(rows().length, 0, "Merle's stack starts folded");
  assert(/2 threads/.test(personEl("Merle Mikkelsen").textContent || ""), "and says how many it holds");
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(600);
  assert.equal(rows().length, 2, "a click unfolds it: both her threads stand under her");
  assert(marked().length === 1 && marked()[0] === rows()[0], "and the newest is open, its row marked");
  clickEl(rows()[1]);
  await sleep(600);
  assert(marked().length === 1 && marked()[0] === rows()[1], "a click on the other opens it, and the mark moves");
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 60 });
  rows()[1].dispatchEvent(event);
  await sleep(300);
  assert(event.defaultPrevented, "a right-click on a conversation in the stack is the app's, not the system's");
  const items = [...document.querySelectorAll("[role=menuitem]")].map((b) => (b.textContent || "").trim());
  assert(items.includes("Reply") && items.includes("Forward") && items.includes("Move to folder"), items.join(","));
  assert(!items.some((i) => / all 2/.test(i)), "the conversation's own menu, not the stack's: " + items.join(","));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(200);
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(300);
  assert.equal(rows().length, 0, "and a click on her row folds the stack");
  pass("a person with several threads is a stack: a click unfolds it and opens the newest, marked");
  pass("a right-click on a conversation in an open stack gives that conversation's own menu");
}

/**
 * A conversation in an open stack has the quick actions a thread row has,
 * and each acts on that one conversation (reported 2026-11-27).
 */
async function stackThreadQuickActions() {
  await mount({ people: true });
  const rows = () => [...document.querySelectorAll("[data-stack-thread]")];
  clickEl(personEl("Merle Mikkelsen"));
  await sleep(600);
  assert.equal(rows().length, 2, "her stack is open");
  const second = rows()[1];
  const [, threadId] = (second.getAttribute("data-stack-thread") || "").split("|");
  const archive = second.parentElement?.querySelector('button[aria-label="Archive"]');
  assert(archive, "the conversation's row has an Archive button");
  for (const label of ["Delete", "Snooze"]) {
    assert(
      second.parentElement?.querySelector(`button[aria-label="${label}"]`),
      `and a ${label} button`
    );
  }
  clickEl(archive);
  await sleep(600);
  assert.deepEqual(server.postsTo("/api/mail/archive"), [threadId], "only that conversation is archived");
  pass("a conversation in an open stack has the row's quick actions, and Archive takes only it");
}

async function personCardMenuSnoozes() {
  await mount({ people: true });
  await openPersonPane();
  const card = [...document.querySelectorAll('[role="button"]')].find((el) =>
    (el.textContent || "").includes(CHOIR.subject)
  );
  assert(card, "the person pane shows the choir conversation as a card");
  card.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })
  );
  await sleep(300);
  assert(menuItem("Snooze…"), "a right-click on the card opens the row menu");
  assert(menuItem("Reply"), "the same menu the list rows have");
  clickEl(menuItem("Snooze…"));
  await sleep(500);
  const tomorrow = [...document.querySelectorAll("button")].find((b) =>
    (b.textContent || "").includes("Tomorrow")
  );
  assert(tomorrow, "the snooze times are up");
  clickEl(tomorrow);
  await sleep(700);
  const sent = postsOf("/api/mail/snooze");
  assert.equal(sent.length, 1, "one snooze is asked for");
  assert.equal(sent[0].body.threadId, "choir-1", "for the conversation that was right-clicked");
  pass("a right-click on a person's conversation opens the row menu, and Snooze… snoozes it");
}

async function deleteAllForAPerson() {
  await mount({ people: true });
  await openPersonPane();
  const deleteAll = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("title") || "").startsWith("Delete all 2 conversations with Merle")
  );
  assert(deleteAll, "the person pane offers Delete all");
  clickEl(deleteAll);
  await sleep(300);
  assert.equal(postsOf("/api/mail/trash").length, 0, "nothing goes before the question");
  const confirm = [...document.querySelectorAll("button")].filter(
    (b) => (b.textContent || "").trim() === "Delete all"
  );
  assert.equal(confirm.length, 2, "the question has its own Delete all");
  clickEl(confirm[1]);
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/trash")].sort(), ["choir-1", "robes-1"]);
  assert(!personEl("Merle Mikkelsen"));
  pass("Delete all for a person asks first, then sends each thread to Trash");

  undoKey();
  await sleep(700);
  assert.deepEqual([...server.postsTo("/api/mail/untrash")].sort(), ["choir-1", "robes-1"]);
  assert(personEl("Merle Mikkelsen"));
  pass("one Command+Z brings them back");
}

async function restoreAndDeleteForeverInTrash() {
  await mount();
  server.trashed = new Set(["loan-1", "bike-1"]);
  clickEl(buttonNamed("Trash"));
  await sleep(800);
  assert(inList(LOAN) && inList(BIKE), "Trash lists what is in it");
  assert(!inList(CHOIR), "and nothing else");

  await open(LOAN);
  clickEl(buttonNamed("Restore"));
  await sleep(700);
  assert.deepEqual(server.postsTo("/api/mail/untrash"), ["loan-1"]);
  assert(!inList(LOAN), "restored, it leaves Trash");
  pass("Restore in Trash takes the thread out of Trash");

  await open(BIKE);
  const forever = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") || b.getAttribute("title") || "").startsWith("Delete forever")
  );
  assert(forever, "Trash offers Delete forever");
  clickEl(forever);
  await sleep(300);
  assert.equal(postsOf("/api/mail/delete-forever").length, 0, "nothing goes before the question");
  const confirmPurge = async () => {
    const confirm = document.querySelector("button.bg-red-600");
    assert(confirm, "the question is up");
    clickEl(confirm);
    await sleep(500);
  };
  /** The countdown pill the delete hands to toast.custom, newest last. */
  const pill = () => {
    const custom = toasts.filter((x) => x.kind === "custom");
    return custom[custom.length - 1]?.message();
  };
  await confirmPurge();
  assert(!inList(BIKE), "the row leaves at once");
  assert.equal(postsOf("/api/mail/delete-forever").length, 0, "but nothing is deleted yet");
  const count = pill();
  assert(count, "the count is up, with its Undo");
  count.props.onUndo();
  await sleep(500);
  assert(inList(BIKE), "Undo inside the count brings it back");
  pass("Delete forever asks first, and Undo inside the count deletes nothing");

  await open(BIKE);
  clickEl(
    [...document.querySelectorAll("button")].find((b) =>
      (b.getAttribute("aria-label") || b.getAttribute("title") || "").startsWith("Delete forever")
    )
  );
  await sleep(300);
  await confirmPurge();
  await sleep(PURGE_UNDO_SECONDS * 1000 + 500);
  assert.deepEqual(server.postsTo("/api/mail/delete-forever"), ["bike-1"]);
  assert(!inList(BIKE));
  pass("and when the count runs out, the thread is deleted");
}

async function lastThreadOfAPersonLandsOnTheNext() {
  await mount({ people: true });
  // Otto has one conversation, so his row opens it.
  clickEl(personEl("Otto Brink"));
  await sleep(600);
  assert(reading(2), "Otto's one conversation is open");
  clickEl(paneAction("Archive"));
  await sleep(800);
  assert.deepEqual(server.postsTo("/api/mail/archive"), ["bike-1"]);
  assert(!personEl("Otto Brink"), "his row has gone with it");
  const astaPane = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("title") || "").startsWith("Archive all 2 conversations with Asta")
  );
  assert(astaPane, "the next person, Asta, is open");
  pass("archiving a person's last conversation opens the next person");
}

async function scheduledReplyAtTheEndOfItsThread() {
  await mount();
  server.held = [
    {
      ...FAILED,
      id: "held-2",
      status: "waiting",
      error: undefined,
      sendAt: "2099-01-01T09:00:00.000Z",
      bodyText: "Count me in for Thursday.",
    },
  ];
  await open(CHOIR);
  await sleep(600);
  assert(
    (document.body.textContent || "").includes("Count me in for Thursday."),
    "the held reply stands at the end of its thread"
  );
  pass("a reply the provider is holding stands at the end of its thread");

  // Edit on the held reply opens the composer with its recipient and an active "Send at …" button.
  const editBtn = [...document.querySelectorAll("button")].find(
    (b) => (b.textContent || "").trim() === "Edit"
  );
  assert(editBtn, "the held reply offers Edit");
  clickEl(editBtn);
  await sleep(300);
  const composerText = document.querySelector("[data-mail-reply-open]")?.textContent || "";
  assert(
    composerText.includes("merle@sangkor.example") && !composerText.includes("add recipient"),
    `Edit carries the held reply's recipient: ${composerText}`
  );
  const sendMain = document.querySelector("[data-send-main]");
  assert(
    sendMain && !sendMain.disabled && (sendMain.textContent || "").includes("Send at "),
    `Send at … is enabled when editing a scheduled reply: disabled=${sendMain?.disabled}, text=${sendMain?.textContent}`
  );
  pass("Edit on a scheduled reply keeps its recipient so Send at … stays enabled");
}

/** The thread the list draws first: the pinned band stands above the rest. */
const firstRow = () =>
  ROWS.find((r) =>
    (document.querySelector("[data-thread-key]")?.textContent || "").includes(r.summary.subject)
  )?.summary.threadId;
const pinKey = () => press("i", { metaKey: true, shiftKey: true, code: "KeyI" });

async function pinnedThreadArchivedAndDeleted() {
  await mount();
  await open(LOAN);
  pinKey();
  await sleep(500);
  assert.equal(firstRow(), "loan-1", "the pinned thread stands first");
  clickEl(paneAction("Archive"));
  await sleep(700);
  assert(!inList(LOAN), "archiving takes the pin off: the band does not keep drawing it");
  undoKey();
  await sleep(700);
  assert(inList(LOAN), "Command+Z brings it back");
  assert.equal(firstRow(), "loan-1", "with its pin");
  pass("archiving a pinned thread takes the pin off, and Command+Z puts both back");

  await open(BIKE);
  pinKey();
  await sleep(500);
  clickEl(paneAction("Delete"));
  await sleep(700);
  assert(!inList(BIKE), "a pinned thread sent to Trash leaves the list");
  undoKey();
  await sleep(700);
  assert(inList(BIKE), "Command+Z takes it out of Trash");
  assert(
    [...document.querySelectorAll("[data-thread-key]")].slice(0, 2).some((el) =>
      (el.textContent || "").includes(BIKE.subject)
    ),
    "and it is pinned again"
  );
  pass("deleting a pinned thread takes the pin off, and Command+Z puts both back");
}

async function failedArchiveKeepsThePin() {
  await mount();
  server.failing.add("/api/mail/archive");
  await open(GARDEN);
  pinKey();
  await sleep(500);
  assert.equal(firstRow(), "garden-1");
  clickEl(paneAction("Archive"));
  await sleep(900);
  assert.equal(server.postsTo("/api/mail/archive").length, 1, "the archive was asked for");
  assert(inList(GARDEN), "a refused archive puts the row back");
  assert.equal(firstRow(), "garden-1", "with its pin");
  assert(toasts.some((x) => x.kind === "error"), "and says it failed");
  pass("an archive the provider refuses puts the row and its pin back");
}

/**
 * Offline, on an Exchange mailbox: the page's archive runs the app's own
 * action, which cannot reach the server. The row leaves and stays gone,
 * and nothing says it failed: the archive is in the copy and the queue,
 * and goes to the server when it can (a KU tester, 2026-10-15).
 */
async function archiveOfflineStaysGone() {
  await mount();
  const ews = [];
  const queued = [];
  /** The local copy of the bike thread: one message, in the inbox. */
  const copy = [{
    messageId: "bike-1-m1", threadId: "bike-1", folder: "", uid: null, rfcMessageId: "<bike-1-m1@example.test>",
    fromName: "Otto Brink", fromEmail: "otto@gaarden.example", to: [], cc: [], bcc: [], subject: BIKE.subject,
    snippet: "", sentAt: 1, hasAttachments: false, unread: false, starred: false, isDraft: false, labels: ["INBOX"],
  }];
  const tree = {
    syncState: "h-1",
    wellKnown: { inbox: "f-inbox", archive: "f-arch", deleteditems: "f-trash", msgfolderroot: "f-root" },
    folders: Object.fromEntries([["f-inbox", "Inbox"], ["f-arch", "Archive"], ["f-trash", "Deleted Items"]].map(([id, name]) =>
      [id, { id, parentId: "f-root", name, folderClass: "IPF.Note", total: 1, unread: 0, childCount: 0 }])),
  };
  const store = (op, a) => {
    if (op === "accounts.exists") return a.provider === "exchange" && a.email === ACCOUNT;
    if (op === "accounts.listForOwner" || op === "accounts.listAll")
      return a.provider === "exchange" ? [{ email: ACCOUNT, ownerId: "local", inMailTab: true }] : [];
    if (op === "settings.get") return a.key === `dh-mail-exchange-folders:${ACCOUNT}` ? JSON.stringify(tree) : null;
    if (op === "sync.list") return [{ account: ACCOUNT, folder: "", phase: "paused", lastOkAt: 1 }];
    if (op === "messages.thread") return { messages: copy.filter((r) => r.threadId === a.threadId) };
    if (op === "messages.upsertMany") {
      for (const r of a.rows) copy.splice(copy.findIndex((x) => x.messageId === r.messageId), 1, r);
      return a.rows.length;
    }
    if (op === "actions.enqueue") {
      // The rows go with the action, as the store writes them.
      for (const r of a.rows ?? []) copy.splice(copy.findIndex((x) => x.messageId === r.messageId), 1, r);
      return queued.push(a);
    }
    if (op === "actions.pending") return queued.map((q, i) => ({ id: i + 1, account: q.account, threadId: q.threadId, kind: q.kind, payload: q.payload, attempts: 0, lastError: null }));
    if (op === "actions.failed") return { givenUp: false };
    return null;
  };
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        if (cmd === "mail_store_call") return store(args.op, args.args);
        if (cmd.startsWith("mail_ews_")) {
          ews.push(cmd);
          throw new Error("ews:network: Could not reach the server.");
        }
        return null;
      },
    },
  };
  invalidateConnectedMailAccountsCache();
  try {
    server.routes.set("/api/mail/archive", (body) => archiveMailThread(body.account, body.threadId));
    server.outOfInbox = () => new Set(copy.filter((r) => !r.labels.includes("INBOX")).map((r) => r.threadId));
    await open(BIKE);
    clickEl(paneAction("Archive"));
    await sleep(900);
    assert.deepEqual(server.postsTo("/api/mail/archive"), ["bike-1"]);
    assert.deepEqual(ews, ["mail_ews_move"], "one try at the server, which cannot be reached");
    assert.equal(queued.length, 1, "the archive waits in the queue");
    assert.deepEqual(copy[0].labels, [], "and is in the copy: out of the inbox");
    assert(!inList(BIKE), "the row has left the list");
    assert(!toasts.some((x) => x.kind === "error"), `no toast says it failed: ${JSON.stringify(toasts.map((x) => x.message))}`);
    // The list read again, from the copy: the row does not come back.
    clickEl([...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || "") === "Sync inbox"));
    await sleep(600);
    assert(!inList(BIKE), "a new read of the list does not bring the row back");
    pass("offline, an Exchange archive leaves the row gone, with no error, and waits in the queue");
  } finally {
    delete window.__TAURI__;
    invalidateConnectedMailAccountsCache();
  }
}

async function main() {
  try {
    await loadMoreUnderUnreadOnly();
    await refreshKeepsLoadedRows();
    await escapeClosesTheThread();
    await archiveThenCommandZ();
    await deleteThenCommandZ();
    await toastUndoTakesBackItsOwn();
    await archiveWithTheListAway();
    await arrowKeysWalkTheList();
    await arrowKeysWalkTheDrafts();
    await aSearchShowsTheHiddenList();
    await rangeSelectionArchive();
    await commandClickSelection();
    await selectionPaneSnooze();
    await snoozeEveryRowLeavesNothingOpen();
    await snoozeSelectionOpensTheRowAfter();
    await snoozeAStackLeavesNoneOfItOpen();
    await rightClickSelection();
    await archiveAPersonThenCommandZ();
    await archiveKeyOnAPerson();
    await replyCardMinimises();
    await commandNOpensANewMessage();
    await autoReplyLineAndManage();
    await outboxTryAgain();
    await outboxRowMenu();
    await syncSaysWhatArrived();
    await windowKeys();
    await editAsNewFromTheRowMenu();
    await forwardFromAChatPopout();
    await editAsNewFromAChatPopout();
    await personMenuAndSearch();
    await readAndUnread();
    await pinTheOpenThread();
    await snoozeThenCommandZ();
    await personCardMenuSnoozes();
    await stacksOpenInTheList();
    await stackThreadQuickActions();
    await moveToFolderAndJunk();
    await deleteAllForAPerson();
    await restoreAndDeleteForeverInTrash();
    await lastThreadOfAPersonLandsOnTheNext();
    await scheduledReplyAtTheEndOfItsThread();
    await pinnedThreadArchivedAndDeleted();
    await failedArchiveKeepsThePin();
    await archiveOfflineStaysGone();
    await pauseFromSyncAndResume();
    root?.unmount();
    process.exit(0);
  } catch (err) {
    console.error("the mounted walk failed:", err);
    if (unknownPaths.size) {
      console.error("paths the fixture transport did not know:", [...unknownPaths]);
    }
    process.exit(1);
  }
}

void main();
