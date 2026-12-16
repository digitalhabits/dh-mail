/**
 * The walk itself — see mounted-pause-watch.test.mjs.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { UnpauseChallengeHost, requestUnpauseChallenge } from "@/components/mail/UnpauseChallenge";
import { PauseWatchBanner } from "@/components/mail/pause-watch-banner";
import { PersonPane } from "@/components/mail/PersonPane";
import { PersonReaderWindow } from "@/components/mail/PersonReaderWindow";
import { ReplyReaderWindow } from "@/components/mail/ReplyReaderWindow";
import { PersonRowMenu, ThreadRowMenu } from "@/components/mail/ThreadListRow";
import { ThreadToolbarOverflow } from "@/components/mail/ThreadToolbarOverflow";
import { HoursFrictionPage } from "@/components/mail/hours-friction-page";
import { setMailWatchWords } from "@/components/mail/use-mail-pause";
import { usePausedWatchedThreads } from "@/components/mail/use-paused-watched-threads";
import {
  toggleThreadWatchWithChallenge,
  useComposePauseWatch,
} from "@/components/mail/use-paused-watches";
import { useThreadStream, useThreadStreamState } from "@/components/mail/use-thread-stream";
import { setMailApiTransport } from "@/lib/mail/api";
import { hideRow, newHiddenRows } from "@/lib/mail/hidden-rows";
import { setMailLang } from "@/lib/mail/i18n";
import { readCachedList } from "@/lib/mail/list-cache";
import { recipientsFromEmails } from "@/lib/mail/contact-list-types";
import { threadDraftKey } from "@/lib/mail/local-drafts";
import { setCachedMailThread } from "@/lib/mail/thread-cache";
import { installStores } from "./mounted-handover-stores.mjs";
import {
  isPersonWatchedWhilePaused,
  isThreadWatchedWhilePaused,
  noteWatchedThreadArchived,
  resetPausedWatchesCache,
  unwatchPersonWhilePaused,
  unwatchThreadWhilePaused,
  watchPersonWhilePaused,
  watchThreadWhilePaused,
} from "@/lib/mail/pause-watch";
import {
  MAIL_LAST_LIVE_READ_KEY,
  MAIL_PAUSE_KEY,
  PERSON_WINDOW_PREFIX,
} from "@/lib/mail/storage-keys";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ME = "vera@mail.test";

const row = (threadId, lastAt, snippet = "Earlier message") => ({
  account: ME,
  threadId,
  subject: `Subject ${threadId}`,
  fromName: "Sam Writer",
  fromEmail: "sam@example.org",
  snippet,
  lastAt: new Date(lastAt).toISOString(),
  unread: false,
  messageCount: 1,
  tab: "people",
});

const asked = [];
const threadResponses = new Map();
const threadResponseDelays = new Map();
let sentRows = [];
let watchSearchRows = [];

setMailApiTransport(async (path) => {
  asked.push(path);
  const url = new URL(path, "http://x");
  if (url.pathname === "/api/mail/threads" && url.searchParams.get("watchBypass") === "1") {
    return new Response(JSON.stringify({ success: true, threads: watchSearchRows }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname === "/api/mail/threads" && url.searchParams.get("folder") === "sent") {
    return new Response(JSON.stringify({ success: true, threads: sentRows }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname === "/api/mail/thread") {
    const id = url.searchParams.get("id");
    const delay = threadResponseDelays.get(id) ?? 0;
    if (delay > 0) await sleep(delay);
    const detail = threadResponses.get(id) ?? null;
    return new Response(JSON.stringify({ success: true, thread: detail }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.pathname.startsWith("/api/mail/folders")) {
    return new Response(JSON.stringify({ folders: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ success: true, threads: [] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

let shown = [];
let setShown = null;
function PausedInbox({ pauseState, initialRows, inboxShown = true, hiddenRowsRef, listViewIdRef }) {
  const [threads, setThreads] = React.useState(initialRows);
  const threadsRef = React.useRef(threads);
  threadsRef.current = threads;
  shown = threads;
  setShown = setThreads;
  usePausedWatchedThreads({
    inboxShown,
    listEmails: [ME],
    pauseState,
    threadsRef,
    setThreads,
    viewerId: "viewer",
    listCacheKey: inboxShown ? "inbox" : "search:notes",
    hiddenRowsRef,
    listViewIdRef,
  });
  return null;
}

let composeWatchState = null;
function ComposeWatchProbe({ from }) {
  composeWatchState = useComposePauseWatch(from);
  return null;
}

const paintedSnapshots = [];
function StreamPaintProbe({ account, threadId, refreshToken }) {
  const stream = useThreadStreamState();
  const scrollRef = React.useRef(null);
  const zoomRef = React.useRef(1);
  useThreadStream(stream, {
    account,
    threadId,
    refreshToken,
    zoom: 1,
    zoomRef,
    scrollRef,
    streamNode: null,
  });
  if (stream.thread) {
    paintedSnapshots.push(stream.thread.messages.map((m) => m.id).join(","));
  }
  return React.createElement(
    "div",
    { "data-stream-probe": "" },
    stream.thread?.messages.map((m) => m.bodyText).join(" | ") ?? ""
  );
}

async function main() {
  resetPausedWatchesCache();
  const now = Date.now();
  const cutOff = now - 30 * 60_000;
  const paused = { pausedUntil: now + 60 * 60_000, quietHours: [] };
  window.localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify(paused));
  window.localStorage.setItem(MAIL_LAST_LIVE_READ_KEY, JSON.stringify({ [ME]: cutOff }));

  const initialRows = [
    row("t-other", cutOff - 10_000, "Before pause"),
    row("t-watched", cutOff - 60_000, "Send me your paper tonight"),
  ];

  // A reply arrived after cutOff on the watched thread, AND another arrived on the unwatched thread.
  const replyAt = cutOff + 10 * 60_000;
  threadResponses.set("t-watched", {
    account: ME,
    threadId: "t-watched",
    subject: "Paper draft",
    hasOlder: false,
    hasNewer: false,
    reply: { to: ["sam@example.org"], allTo: ["sam@example.org"], allCc: [], subject: "Re: Paper draft", inReplyTo: "", references: "" },
    messages: [
      {
        id: "m1",
        fromName: "Vera",
        fromEmail: ME,
        toEmails: ["sam@example.org"],
        ccEmails: [],
        sentAt: new Date(cutOff - 60_000).toISOString(),
        snippet: "Send me your paper tonight",
        bodyText: "Send me your paper tonight",
        own: true,
        unread: false,
      },
      {
        id: "m2",
        fromName: "Sam Writer",
        fromEmail: "sam@example.org",
        toEmails: [ME],
        ccEmails: [],
        sentAt: new Date(replyAt).toISOString(),
        snippet: "Here is my finished paper",
        bodyText: "Here is my finished paper",
        own: false,
        unread: true,
      },
    ],
  });
  threadResponses.set("t-other", {
    account: ME,
    threadId: "t-other",
    subject: "Newsletter",
    hasOlder: false,
    hasNewer: false,
    reply: { to: ["news@example.org"], allTo: ["news@example.org"], allCc: [], subject: "Re: Newsletter", inReplyTo: "", references: "" },
    messages: [
      {
        id: "m3",
        fromName: "News",
        fromEmail: "news@example.org",
        toEmails: [ME],
        ccEmails: [],
        sentAt: new Date(replyAt + 60_000).toISOString(),
        snippet: "Unwatched reply after pause",
        bodyText: "Unwatched reply after pause",
        own: false,
        unread: true,
      },
    ],
  });

  // Mark t-watched while pause is already active.
  watchThreadWhilePaused({ account: ME, threadId: "t-watched" });

  document.body.innerHTML = '<div id="r"></div>';
  const root = createRoot(document.getElementById("r"));
  try {
    root.render(React.createElement(PausedInbox, { pauseState: paused, initialRows }));
    await sleep(80);

    assert.equal(shown[0].threadId, "t-watched", "watched thread moves to the top with its new reply");
    assert.equal(shown[0].snippet, "Here is my finished paper");
    assert.equal(shown[0].unread, true);
    assert.equal(shown[0].messageCount, 2);
    assert.equal(
      shown.find((t) => t.threadId === "t-other").snippet,
      "Before pause",
      "unwatched thread stays untouched at its pre-pause state"
    );
    assert.ok(
      !asked.some((p) => p.includes("t-other")),
      "unwatched threads are never fetched by the pause watcher"
    );
    pass("watched thread reply surfaces in a paused inbox while unwatched threads stay held back");

    // Pending watch from a newly sent email (no threadId at send time) resolves via Sent and surfaces a reply.
    const sentAt = now - 5_000;
    const replyNewAt = now - 1_000;
    sentRows = [row("t-fresh", sentAt, "Can you send the notes?")];
    threadResponses.set("t-fresh", {
      account: ME,
      threadId: "t-fresh",
      subject: "Morning notes",
      hasOlder: false,
      hasNewer: false,
      reply: { to: ["lin@example.org"], allTo: ["lin@example.org"], allCc: [], subject: "Re: Morning notes", inReplyTo: "", references: "" },
      messages: [
        {
          id: "m-fresh-1",
          fromName: "Vera",
          fromEmail: ME,
          toEmails: ["lin@example.org"],
          ccEmails: [],
          sentAt: new Date(sentAt).toISOString(),
          snippet: "Can you send the notes?",
          bodyText: "Can you send the notes?",
          own: true,
          unread: false,
          rfcMessageId: "<fresh-1@mail.test>",
        },
        {
          id: "m-fresh-2",
          fromName: "Lin Reader",
          fromEmail: "lin@example.org",
          toEmails: [ME],
          ccEmails: [],
          sentAt: new Date(replyNewAt).toISOString(),
          snippet: "Notes attached here",
          bodyText: "Notes attached here",
          own: false,
          unread: true,
        },
      ],
    });
    watchThreadWhilePaused({
      account: ME,
      rfcMessageId: "<fresh-1@mail.test>",
      subject: "Morning notes",
      to: ["lin@example.org"],
    });
    await sleep(100);

    assert.ok(isThreadWatchedWhilePaused(ME, "t-fresh"), "pending watch resolved its threadId from Sent");
    assert.equal(shown[0].threadId, "t-fresh", "reply to newly sent watched email surfaces into paused inbox");
    assert.equal(shown[0].snippet, "Notes attached here");
    pass("pending watch from a newly sent email resolves via Sent and surfaces replies");

    // Item 1: Stopping a watch while paused rolls the row back to its pre-cut-off state (and removes watch-only rows)
    // in BOTH list state AND list cache.
    unwatchThreadWhilePaused(ME, "t-watched");
    unwatchThreadWhilePaused(ME, "t-fresh");
    await sleep(100);
    assert.ok(!shown.some((t) => t.threadId === "t-fresh"), "Item 1: watch-only row is removed on Stop");
    const rolledBack = shown.find((t) => t.threadId === "t-watched");
    assert.ok(rolledBack, "Item 1: pre-pause conversation stays in Inbox after Stop");
    assert.equal(rolledBack.messageCount, 1, "Item 1: row count rolls back to pre-cut-off count on Stop");
    assert.equal(rolledBack.snippet, "Send me your paper tonight", "Item 1: row snippet rolls back on Stop");
    assert.equal(rolledBack.unread, false, "Item 1: row unread dot clears back to pre-cut-off state on Stop");
    const cachedAfterStop = readCachedList("viewer", "inbox");
    assert.ok(
      !cachedAfterStop?.threads.some((t) => t.threadId === "t-fresh"),
      "Item 1: list cache drops watch-only row on Stop"
    );
    assert.equal(
      cachedAfterStop?.threads.find((t) => t.threadId === "t-watched")?.messageCount,
      1,
      "Item 1: list cache rolls back row count on Stop"
    );
    pass("Item 1: stopping a watch rolls the list row and cache back to pre-cut-off state and drops watch-only rows");

    // Item 2: A warm thread cache holding a post-cut-off message never paints that held-back message on frame 1.
    const warmHeldDetail = {
      account: ME,
      threadId: "t-warm-held",
      subject: "Warm cached",
      hasOlder: false,
      hasNewer: false,
      reply: { to: ["bo@mail.test"], allTo: ["bo@mail.test"], allCc: [], subject: "Re: Warm cached", inReplyTo: "", references: "" },
      messages: [
        {
          id: "mw-1",
          account: ME,
          fromName: "Vera",
          fromEmail: ME,
          toEmails: ["bo@mail.test"],
          ccEmails: [],
          sentAt: new Date(cutOff - 60_000).toISOString(),
          snippet: "Visible before pause",
          bodyText: "Visible before pause",
          own: true,
          unread: false,
        },
        {
          id: "mw-2",
          account: "bo@mail.test",
          fromName: "Vera Other",
          fromEmail: "bo@mail.test",
          toEmails: [ME],
          ccEmails: [],
          sentAt: new Date(replyAt).toISOString(),
          snippet: "SECRET_HELD_BACK_BODY",
          bodyText: "SECRET_HELD_BACK_BODY",
          own: true,
          unread: true,
        },
      ],
    };
    threadResponses.set("t-warm-held", warmHeldDetail);
    setCachedMailThread(ME, "t-warm-held", warmHeldDetail, new Date(cutOff - 60_000).toISOString());
    paintedSnapshots.length = 0;
    root.render(
      React.createElement(StreamPaintProbe, {
        account: ME,
        threadId: "t-warm-held",
        refreshToken: new Date(cutOff - 60_000).toISOString(),
      })
    );
    await sleep(60);
    assert.ok(
      paintedSnapshots.length > 0 && paintedSnapshots.every((ids) => !ids.includes("mw-2")),
      `Item 2: held-back message must never paint on any render (saw: ${paintedSnapshots.join(" ; ")})`
    );
    assert.ok(!(document.body.textContent ?? "").includes("SECRET_HELD_BACK_BODY"));
    pass("Item 2: held-back reply in warm cache or fetch never paints on screen, not even for one frame");

    // Item 5a: Archived watched thread stays absent until a reply arrives AFTER archivedAt, then wakes into paused inbox.
    const archInitial = [row("t-other", cutOff - 10_000, "Before pause")];
    const archivedAtMs = replyAt + 60_000;
    threadResponses.set("t-arch", {
      account: ME,
      threadId: "t-arch",
      subject: "Archived essay",
      hasOlder: false,
      hasNewer: false,
      reply: { to: ["sam@example.org"], allTo: ["sam@example.org"], allCc: [], subject: "Re: Archived essay", inReplyTo: "", references: "" },
      messages: [
        {
          id: "ma-1",
          fromName: "Sam Writer",
          fromEmail: "sam@example.org",
          toEmails: [ME],
          ccEmails: [],
          sentAt: new Date(replyAt).toISOString(),
          snippet: "Already read before archive",
          bodyText: "Already read before archive",
          own: false,
          unread: false,
        },
      ],
    });
    watchThreadWhilePaused({ account: ME, threadId: "t-arch" });
    noteWatchedThreadArchived(ME, "t-arch", archivedAtMs);
    root.render(React.createElement(PausedInbox, { key: "arch", pauseState: paused, initialRows: archInitial }));
    await sleep(80);
    assert.ok(!shown.some((t) => t.threadId === "t-arch"), "archived watched thread does not bounce back for already-seen reply");
    threadResponses.set("t-arch", {
      ...threadResponses.get("t-arch"),
      messages: [
        ...threadResponses.get("t-arch").messages,
        {
          id: "ma-2",
          fromName: "Sam Writer",
          fromEmail: "sam@example.org",
          toEmails: [ME],
          ccEmails: [],
          sentAt: new Date(Date.now() + 5_000).toISOString(),
          snippet: "New overnight reply after archive",
          bodyText: "New overnight reply after archive",
          own: false,
          unread: true,
        },
      ],
    });
    window.dispatchEvent(new Event("focus"));
    await sleep(80);
    assert.equal(shown[0].threadId, "t-arch", "new reply after archive brings archived watched thread back to paused inbox");
    assert.equal(shown[0].snippet, "New overnight reply after archive");
    unwatchThreadWhilePaused(ME, "t-arch");
    pass("archived watched thread stays out until a reply arrives after archive, then surfaces in paused inbox");

    // In-flight watched poll race: deleting and soft-hiding a watched thread while
    // /api/mail/thread is in flight must never put it back into the paused inbox.
    const hiddenRef = { current: newHiddenRows() };
    const viewRef = { current: "view:inbox" };
    threadResponses.set("t-race", {
      ...threadResponses.get("t-watched"),
      threadId: "t-race",
    });
    threadResponseDelays.set("t-race", 80);
    watchThreadWhilePaused({ account: ME, threadId: "t-race" });
    root.render(
      React.createElement(PausedInbox, {
        key: "race",
        pauseState: paused,
        initialRows: [row("t-other", cutOff - 10_000, "Before pause"), row("t-race", cutOff - 60_000, "Before delete")],
        hiddenRowsRef: hiddenRef,
        listViewIdRef: viewRef,
      })
    );
    await sleep(20);
    // Reader deletes t-race while the poll is still waiting on /api/mail/thread.
    hideRow(hiddenRef.current, `${ME}|t-race`, viewRef.current, Date.now() + 60_000);
    setShown((cur) => cur.filter((t) => t.threadId !== "t-race"));
    unwatchThreadWhilePaused(ME, "t-race");
    await sleep(120);
    threadResponseDelays.delete("t-race");
    assert.ok(
      !shown.some((t) => t.threadId === "t-race"),
      "a watched thread deleted mid-poll does not reappear in the paused inbox"
    );
    pass("deleting a watched thread while a poll is in flight never puts it back");

    // Item 5b + Item 1: Watching a thread mid-pause in a search list updates its count & snippet at once without inserting absent rows, and Stop rolls it back.
    const searchInitial = [row("t-watched", cutOff - 60_000, "Send me your paper tonight")];
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(PausedInbox, {
          key: "search",
          pauseState: paused,
          initialRows: searchInitial,
          inboxShown: false,
        }),
        React.createElement(StreamPaintProbe, {
          key: "search-stream",
          account: ME,
          threadId: "t-watched",
          refreshToken: new Date(cutOff - 60_000).toISOString(),
        })
      )
    );
    await sleep(60);
    watchThreadWhilePaused({ account: ME, threadId: "t-watched" });
    watchThreadWhilePaused({ account: ME, threadId: "t-fresh" });
    await sleep(80);
    assert.equal(shown.length, 1, "search list does not insert absent watched threads");
    assert.equal(shown[0].messageCount, 2, "search row updates its message count when watched mid-pause");
    assert.equal(shown[0].snippet, "Here is my finished paper");
    unwatchThreadWhilePaused(ME, "t-watched");
    unwatchThreadWhilePaused(ME, "t-fresh");
    await sleep(80);
    assert.equal(shown.length, 1, "search list keeps pre-cut-off row after Stop");
    assert.equal(shown[0].messageCount, 1, "search row rolls back message count after Stop");
    assert.equal(shown[0].snippet, "Send me your paper tonight", "search row rolls back snippet after Stop");
    assert.equal(shown[0].unread, false, "search row rolls back unread dot after Stop");
    pass("watching a thread mid-pause updates its count in a search list at once without inserting absent rows, and Stop rolls it back");

    // Item 1: Fail-closed when no UnpauseChallengeHost is mounted.
    root.render(null);
    await sleep(20);
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({ pausedUntil: Date.now() + 60 * 60_000, quietHours: [], unpauseWords: 40 })
    );
    assert.equal(await requestUnpauseChallenge(3), false, "requestUnpauseChallenge fails closed with no host mounted");
    const noHostResult = await toggleThreadWatchWithChallenge(ME, "t-no-host");
    assert.equal(noHostResult, false, "watch toggle fails closed when words are required and no host is mounted");
    assert.ok(!isThreadWatchedWhilePaused(ME, "t-no-host"));
    pass("friction gate fails closed when no UnpauseChallengeHost is mounted");

    // Friction gate while paused: asks for words before enabling, free when cancelling or turning off.
    root.render(React.createElement(UnpauseChallengeHost));
    await sleep(30);

    const gatedPromise = toggleThreadWatchWithChallenge(ME, "t-gated");
    await sleep(40);
    const dialogText = document.body.textContent ?? "";
    assert.ok(dialogText.includes("Let replies come through while paused?"), "friction dialog opens when watching while paused");
    assert.ok(
      dialogText.includes("Change what getting mail early takes"),
      "paused friction dialog hint names the paused mailbox menu item"
    );
    const cancelBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel");
    assert.ok(cancelBtn, "Cancel button is present in friction dialog");
    cancelBtn.click();
    const cancelled = await gatedPromise;
    assert.equal(cancelled, false, "cancelling the friction dialog leaves the thread unwatched");
    assert.ok(!isThreadWatchedWhilePaused(ME, "t-gated"));
    pass("watching a conversation while paused with friction opens the word challenge with accurate hint and respects Cancel");

    // Turning off an existing watch while paused needs no words.
    watchThreadWhilePaused({ account: ME, threadId: "t-stop-free" });
    const stopped = await toggleThreadWatchWithChallenge(ME, "t-stop-free");
    assert.equal(stopped, false);
    assert.ok(!isThreadWatchedWhilePaused(ME, "t-stop-free"));
    pass("stopping a watch while paused needs no friction words");

    // Planning ahead while not paused needs no words even when friction is set.
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({ quietHours: [], unpauseWords: 40 })
    );
    const planned = await toggleThreadWatchWithChallenge(ME, "t-plan-ahead");
    assert.equal(planned, true, "watching when not paused succeeds immediately with 0 words");
    assert.ok(isThreadWatchedWhilePaused(ME, "t-plan-ahead"));
    unwatchThreadWhilePaused(ME, "t-plan-ahead");
    pass("watching before a pause starts needs no friction words");

    // Item 2: Compose tick clears and hides when From changes to a mailbox with no pause control.
    const OTHER = "bo@mail.test";
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({
        quietHours: [],
        accounts: { [ME]: { pausedUntil: Date.now() + 60 * 60_000, unpauseWords: 0 } },
      })
    );
    root.render(React.createElement(ComposeWatchProbe, { from: ME }));
    await sleep(40);
    assert.equal(composeWatchState.canWatchWhilePaused, true);
    composeWatchState.setWatchWhilePaused(true);
    await sleep(40);
    assert.equal(composeWatchState.watchWhilePaused, true);
    root.render(React.createElement(ComposeWatchProbe, { from: OTHER }));
    await sleep(40);
    assert.equal(composeWatchState.canWatchWhilePaused, false, "unpaused mailbox with no schedule hides the checkbox");
    assert.equal(composeWatchState.watchWhilePaused, false, "switching From to a mailbox with no pause clears the tick");
    root.render(React.createElement(ComposeWatchProbe, { from: ME }));
    await sleep(40);
    assert.equal(composeWatchState.watchWhilePaused, false, "switching back keeps the tick cleared");
    pass("Compose tick clears and hides when From changes to a mailbox without pause control");

    // Item 4d + Item 5b + Item 5d: HoursFrictionPage hides row when main friction is Off, shows Default when On,
    // narrow overflow menu shows the toggle, and Danish labels render in light and dark themes.
    const noopHide = {
      showWords: 0,
      showWordsOf: () => 0,
      hideAgainMinutes: 15,
      hideAgainOf: () => 15,
      statusOf: () => ({ hidden: false, byHand: false }),
      setShowWordsFor: () => {},
      setHideAgainFor: () => {},
    };
    const makePause = (state) => ({
      state,
      now: new Date(),
      pauseUntil: () => {},
      resume: () => {},
      getEarly: () => {},
      endEarly: () => {},
      setQuietHours: () => {},
      setFollowAllHours: () => {},
      setUnpauseWords: () => {},
    });
    root.render(
      React.createElement(HoursFrictionPage, {
        tab: "new",
        account: ME,
        accounts: [ME],
        labels: new Map(),
        isOutlookAccount: () => false,
        hide: noopHide,
        pause: makePause({ quietHours: [], unpauseWords: 0 }),
        onBack: () => {},
        onOpenAccount: () => {},
      })
    );
    await sleep(30);
    assert.ok(
      !(document.body.textContent ?? "").includes("One conversation while paused"),
      "One conversation while paused is hidden when main friction is Off"
    );
    setMailWatchWords("default", ME);
    root.render(
      React.createElement(HoursFrictionPage, {
        tab: "new",
        account: ME,
        accounts: [ME],
        labels: new Map(),
        isOutlookAccount: () => false,
        hide: noopHide,
        pause: makePause({ quietHours: [], unpauseWords: 40 }),
        onBack: () => {},
        onOpenAccount: () => {},
      })
    );
    await sleep(30);
    const frictionText = document.body.textContent ?? "";
    assert.ok(frictionText.includes("One conversation while paused"));
    assert.ok(frictionText.includes("Default (5 words)"));
    // Item 5c: A brand-new mailbox with no stored watchWords shows Default (5 words) when main friction is 40.
    const FRESH_MAILBOX = "newbox@mail.test";
    root.render(
      React.createElement(HoursFrictionPage, {
        tab: "new",
        account: FRESH_MAILBOX,
        accounts: [ME, FRESH_MAILBOX],
        labels: new Map(),
        isOutlookAccount: () => false,
        hide: noopHide,
        pause: makePause({ quietHours: [], unpauseWords: 40 }),
        onBack: () => {},
        onOpenAccount: () => {},
      })
    );
    await sleep(30);
    const freshText = document.body.textContent ?? "";
    assert.ok(freshText.includes("One conversation while paused"), "new mailbox shows single-conversation row");
    assert.ok(freshText.includes("Default (5 words)"), "new mailbox with no stored value selects Default (5 words)");
    pass("HoursFrictionPage hides single-conversation friction when main is Off and shows Default (5 words) for new mailboxes when main is 40");

    // Narrow thread pane overflow menu contains the watch toggle AND focuses challenge textarea (Item 3).
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({ pausedUntil: Date.now() + 60 * 60_000, quietHours: [], unpauseWords: 40 })
    );
    let overflowClicked = false;
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ThreadToolbarOverflow, {
          hidden: new Set(["watch"]),
          zoom: 1,
          onZoomAdjust: () => {},
          pinned: false,
          watched: false,
          onToggleWatch: () => {
            overflowClicked = true;
            void toggleThreadWatchWithChallenge(ME, "t-overflow-focus");
          },
          unread: false,
          folders: [],
          printLabel: "Print",
          popOutLabel: "Pop out",
        }),
        React.createElement(UnpauseChallengeHost)
      )
    );
    await sleep(30);
    const moreBtn = document.querySelector('button[aria-label="More"]');
    assert.ok(moreBtn, "overflow trigger renders");
    moreBtn.click();
    await sleep(40);
    const watchOverflowBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Let replies come through while paused")
    );
    assert.ok(watchOverflowBtn, "narrow overflow menu renders the watch toggle");
    watchOverflowBtn.click();
    await sleep(100);
    assert.equal(overflowClicked, true);
    assert.equal(
      document.activeElement?.tagName,
      "TEXTAREA",
      `Item 3: challenge textarea must hold focus after opening from overflow menu (got ${document.activeElement?.tagName})`
    );
    const closeOverflowChallenge = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel");
    closeOverflowChallenge?.click();
    await sleep(30);
    pass("Item 3 + 5: narrow overflow menu opens watch challenge and keeps keyboard focus in textarea");

    // Item 4b: Compact pill hides long label and keeps full text in tooltip.
    root.render(React.createElement(PauseWatchBanner, { compact: true, onStop: () => {} }));
    await sleep(20);
    const compactBanner = document.querySelector("[data-pause-watch-banner]");
    assert.ok(compactBanner?.getAttribute("title")?.includes("Replies come through while paused"));
    assert.ok(
      !(compactBanner?.textContent ?? "").includes("Replies come through while paused"),
      "Item 4b: compact pill shows icon and Stop only, with full text in tooltip"
    );
    pass("Item 4b: narrow pill collapses to icon + Stop with full text in tooltip");

    // Danish labels in light and dark themes across pill, friction page, and challenge dialog.
    setMailLang("da");
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({ pausedUntil: Date.now() + 60 * 60_000, quietHours: [], unpauseWords: 40 })
    );
    for (const theme of ["light", "dark"]) {
      root.render(
        React.createElement(
          "div",
          { "data-theme": theme },
          React.createElement(PauseWatchBanner, { onStop: () => {} }),
          React.createElement(HoursFrictionPage, {
            tab: "new",
            account: ME,
            accounts: [ME],
            labels: new Map(),
            isOutlookAccount: () => false,
            hide: noopHide,
            pause: makePause({ quietHours: [], unpauseWords: 40 }),
            onBack: () => {},
            onOpenAccount: () => {},
          }),
          React.createElement(UnpauseChallengeHost)
        )
      );
      await sleep(30);
      const p = toggleThreadWatchWithChallenge(ME, `t-da-${theme}`);
      await sleep(40);
      const daText = document.body.textContent ?? "";
      assert.ok(daText.includes("Svar kommer igennem under pause"));
      assert.ok(daText.includes("Én samtale under pause"));
      assert.ok(daText.includes("Standard (5 ord)"));
      assert.ok(daText.includes("Lad svar komme igennem under pause?"));
      assert.ok(daText.includes("Det kan ændres i postkassemenuen under Ret hvad det kræver at hente post før tid."));
      const daCancel = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Annuller");
      assert.ok(daCancel);
      daCancel.click();
      await p;
    }
    setMailLang("en");
    pass("Danish labels render consistently in light and dark themes");

    // Item 5a: PersonReaderWindow bell opens the word challenge, keeps focus, and Cancel leaves conversation unwatched.
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({ pausedUntil: Date.now() + 60 * 60_000, quietHours: [], unpauseWords: 40 })
    );
    const personDetail = {
      account: ME,
      threadId: "t-person-win",
      subject: "Seminar reading list",
      participants: ["You", "Sam Writer"],
      hasOlder: false,
      hasNewer: false,
      totalMessageCount: 1,
      reply: {
        to: ["sam@example.org"],
        allTo: ["sam@example.org"],
        allCc: [],
        cc: [],
        inReplyTo: "<p-1@example.org>",
        references: "<p-1@example.org>",
      },
      messages: [
        {
          id: "mp-1",
          fromName: "Sam Writer",
          fromEmail: "sam@example.org",
          toEmails: [ME],
          ccEmails: [],
          sentAt: new Date(cutOff - 60_000).toISOString(),
          snippet: "Here is the reading list",
          bodyText: "Here is the reading list",
          own: false,
          unread: false,
          rfcMessageId: "<p-1@example.org>",
        },
      ],
    };
    threadResponses.set("t-person-win", personDetail);
    const personRow = {
      key: "sam@example.org",
      name: "Sam Writer",
      email: "sam@example.org",
      emails: ["sam@example.org"],
      threads: [row("t-person-win", cutOff - 60_000, "Here is the reading list")],
      unread: false,
      lastAt: new Date(cutOff - 60_000).toISOString(),
      snippet: "Here is the reading list",
      subject: "Seminar reading list",
    };
    window.sessionStorage.setItem(PERSON_WINDOW_PREFIX + "sam@example.org", JSON.stringify(personRow));
    root.render(
      React.createElement(PersonReaderWindow, {
        personKey: "sam@example.org",
        accounts: [ME],
      })
    );
    let personBell = null;
    for (let i = 0; i < 30; i += 1) {
      personBell = [...document.querySelectorAll("button")].find((b) =>
        (b.getAttribute("aria-label") || b.getAttribute("title") || "").includes("Let replies come through while paused")
      );
      if (personBell) break;
      await sleep(25);
    }
    assert.ok(personBell, "PersonReaderWindow renders the watch bell button");
    personBell.click();
    await sleep(100);
    assert.ok(
      (document.body.textContent ?? "").includes("Let replies come through while paused?"),
      "PersonReaderWindow bell opens the friction dialog"
    );
    assert.equal(document.activeElement?.tagName, "TEXTAREA", "PersonReaderWindow challenge focuses textarea");
    const personCancel = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel");
    assert.ok(personCancel);
    personCancel.click();
    await sleep(40);
    assert.ok(!isThreadWatchedWhilePaused(ME, "t-person-win"), "Cancel in PersonReaderWindow leaves conversation unwatched");
    pass("Item 5: PersonReaderWindow bell opens friction dialog with focus and Cancel leaves conversation unwatched");

    // Item 5a: ReplyReaderWindow reply overflow checkbox opens the word challenge, keeps focus, and Cancel leaves conversation unwatched.
    const { draftRows } = installStores();
    const replyKey = threadDraftKey(ME, "t-reply-win");
    draftRows.set(replyKey, {
      key: replyKey,
      kind: "thread",
      account: ME,
      threadId: "t-reply-win",
      mode: "reply",
      body: "<p>Draft reply text</p>",
      toList: recipientsFromEmails(["sam@example.org"]),
      ccList: [],
      showCc: false,
      editRecipients: false,
      includeSignature: false,
      fromAccount: ME,
      replyFocus: false,
      quoteMessageId: null,
      attachments: [],
      updatedAt: Date.now(),
    });
    threadResponses.set("t-reply-win", { ...personDetail, threadId: "t-reply-win" });
    root.render(
      React.createElement(ReplyReaderWindow, {
        account: ME,
        threadId: "t-reply-win",
        accounts: [ME],
        subject: "Seminar reading list",
      })
    );
    let replyMoreBtn = null;
    for (let i = 0; i < 30; i += 1) {
      replyMoreBtn = document.querySelector('button[aria-label="Message options"]');
      if (replyMoreBtn) break;
      await sleep(25);
    }
    assert.ok(replyMoreBtn, "ReplyReaderWindow renders the reply overflow menu button");
    replyMoreBtn.click();
    await sleep(50);
    const replyWatchLabel = [...document.querySelectorAll("label")].find((l) =>
      l.textContent?.includes("Let replies come through while paused")
    );
    const replyWatchInput = replyWatchLabel?.querySelector('input[type="checkbox"]');
    assert.ok(replyWatchInput, "ReplyReaderWindow overflow menu renders the watch checkbox");
    replyWatchInput.click();
    await sleep(100);
    assert.ok(
      (document.body.textContent ?? "").includes("Let replies come through while paused?"),
      "ReplyReaderWindow overflow watch checkbox opens the friction dialog"
    );
    assert.equal(document.activeElement?.tagName, "TEXTAREA", "ReplyReaderWindow challenge focuses textarea");
    const replyCancel = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel");
    assert.ok(replyCancel);
    replyCancel.click();
    await sleep(40);
    assert.ok(!isThreadWatchedWhilePaused(ME, "t-reply-win"), "Cancel in ReplyReaderWindow leaves conversation unwatched");
    pass("Item 5: ReplyReaderWindow reply overflow opens friction dialog with focus and Cancel leaves conversation unwatched");

    // 6. Right-click menus ALWAYS show pause-watch options even when unpaused with no quiet hours.
    window.localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify({ quietHours: [] }));
    root.render(
      React.createElement(ThreadRowMenu, {
        account: ME,
        threadId: "t-unpaused",
        x: 20,
        y: 20,
        unread: false,
        pinned: false,
        snoozed: false,
        onToggleRead: () => {},
        onTogglePin: () => {},
        onAction: () => {},
        onDismiss: () => {},
      })
    );
    await sleep(30);
    assert.ok(
      (document.body.textContent ?? "").includes("Let replies come through while paused"),
      "ThreadRowMenu shows pause-watch option even when mailbox has no pause or schedule"
    );
    root.render(
      React.createElement(PersonRowMenu, {
        x: 20,
        y: 20,
        name: "Alma Lind",
        count: 3,
        unread: false,
        pinned: false,
        snoozed: false,
        onToggleRead: () => {},
        onSnooze: () => {},
        onTogglePin: () => {},
        onPopOut: () => {},
        onDismiss: () => {},
        watchPerson: {
          key: "alma@example.org",
          name: "Alma Lind",
          isGroup: false,
          emails: ["alma@example.org"],
          accounts: [ME],
        },
      })
    );
    await sleep(30);
    assert.ok(
      (document.body.textContent ?? "").includes("Let mail from this person come through while paused"),
      "PersonRowMenu shows person pause-watch option even when unpaused"
    );
    root.render(
      React.createElement(PersonRowMenu, {
        x: 20,
        y: 20,
        name: "Alma Lind, Bo Holm",
        count: 2,
        unread: false,
        pinned: false,
        snoozed: false,
        onToggleRead: () => {},
        onSnooze: () => {},
        onTogglePin: () => {},
        onPopOut: () => {},
        onDismiss: () => {},
        watchPerson: {
          key: "group:alma@example.org,bo@example.org",
          name: "Alma Lind, Bo Holm",
          isGroup: true,
          emails: ["alma@example.org", "bo@example.org"],
          accounts: [ME],
        },
      })
    );
    await sleep(30);
    assert.ok(
      (document.body.textContent ?? "").includes("Let mail from this group come through while paused"),
      "PersonRowMenu shows group pause-watch option even when unpaused"
    );
    pass("Right-click menus always show pause-watch options for conversations, people, and groups");

    // 7. Toolbar bell action button shows ONLY when paused (hidden when unpaused even with quiet hours).
    const otherDay = (new Date().getDay() + 3) % 7;
    window.localStorage.setItem(
      MAIL_PAUSE_KEY,
      JSON.stringify({
        quietHours: [{ id: "other-day", days: [otherDay], start: "09:00", end: "17:00" }],
      })
    );
    root.render(
      React.createElement(PersonReaderWindow, {
        personKey: "sam@example.org",
        accounts: [ME],
      })
    );
    await sleep(80);
    const unpausedThreadBell = [...document.querySelectorAll("button")].find((b) =>
      (b.getAttribute("aria-label") || b.getAttribute("title") || "").includes("Let replies come through while paused")
    );
    assert.ok(!unpausedThreadBell, "ThreadPane toolbar bell button is hidden when mailbox is not paused");

    const multiPersonRow = {
      key: "alma@example.org",
      isGroup: false,
      name: "Alma Lind",
      email: "alma@example.org",
      participantCount: 1,
      people: [{ name: "Alma Lind", email: "alma@example.org" }],
      threads: [
        row("t-stack-1", cutOff - 60_000, "First"),
        row("t-stack-2", cutOff - 120_000, "Second"),
      ],
      lastAt: new Date(cutOff - 60_000).toISOString(),
      unread: false,
    };
    root.render(
      React.createElement(PersonPane, {
        row: multiPersonRow,
        onOpenThread: () => {},
        zoom: 1,
        onZoomAdjust: () => {},
        onArchiveAll: () => {},
        onDeleteAll: () => {},
        onToggleRead: () => {},
        onArchiveThread: () => {},
        onTrashThread: () => {},
      })
    );
    await sleep(40);
    assert.ok(
      !(document.body.textContent ?? "").includes("Let mail from this person come through while paused"),
      "PersonPane bell button is hidden when unpaused"
    );
    window.localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify({ pausedUntil: Date.now() + 60 * 60_000, quietHours: [] }));
    window.dispatchEvent(new Event("redd-plan-mail-pause-changed"));
    await sleep(40);
    assert.ok(
      (document.body.textContent ?? "").includes("Let mail from this person come through while paused"),
      "PersonPane bell button appears when paused"
    );
    pass("Bell action button in ThreadPane and PersonPane shows only when paused");

    // 8. Person and group watches surface brand-new threads while paused and remove them on Stop.
    const pauseNow = Date.now();
    const pauseCut = pauseNow - 30 * 60_000;
    const activePause = { pausedUntil: pauseNow + 60 * 60_000, quietHours: [] };
    window.localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify(activePause));
    window.localStorage.setItem(MAIL_LAST_LIVE_READ_KEY, JSON.stringify({ [ME]: pauseCut }));
    watchSearchRows = [
      {
        ...row("t-alma-new", pauseNow - 5_000, "Brand new note from Alma"),
        fromName: "Alma Lind",
        fromEmail: "alma@example.org",
        externalParticipants: [{ name: "Alma Lind", email: "alma@example.org" }],
        unread: true,
      },
      {
        ...row("t-stranger-new", pauseNow - 4_000, "Unrelated mail"),
        fromName: "Cam Park",
        fromEmail: "cam@example.org",
        externalParticipants: [{ name: "Cam Park", email: "cam@example.org" }],
        unread: true,
      },
      {
        ...row("t-group-new", pauseNow - 3_000, "Group update from Bo"),
        fromName: "Bo Holm",
        fromEmail: "bo@example.org",
        externalParticipants: [
          { name: "Bo Holm", email: "bo@example.org" },
          { name: "Alma Lind", email: "alma@example.org" },
        ],
        unread: true,
      },
    ];
    watchPersonWhilePaused({
      key: "alma@example.org",
      name: "Alma Lind",
      isGroup: false,
      emails: ["alma@example.org"],
    });
    assert.ok(isPersonWatchedWhilePaused("alma@example.org"));
    root.render(React.createElement(PausedInbox, { pauseState: activePause, initialRows: [row("t-base", pauseCut - 60_000)] }));
    await sleep(100);
    assert.ok(shown.some((r) => r.threadId === "t-alma-new"), "brand-new thread from watched person surfaces while paused");
    assert.ok(!shown.some((r) => r.threadId === "t-stranger-new"), "unwatched sender stays held back");
    assert.ok(!shown.some((r) => r.threadId === "t-group-new"), "group thread sent by Bo stays held back under Alma-only watch");

    unwatchPersonWhilePaused("alma@example.org");
    await sleep(100);
    assert.ok(!shown.some((r) => r.threadId === "t-alma-new"), "stopping person watch removes watch-only row");
    assert.ok(
      !readCachedList("viewer", "inbox")?.threads.some((r) => r.threadId === "t-alma-new"),
      "stopping person watch removes watch-only row from cache"
    );

    watchPersonWhilePaused({
      key: "group:alma@example.org,bo@example.org",
      name: "Alma Lind, Bo Holm",
      isGroup: true,
      emails: ["alma@example.org", "bo@example.org"],
    });
    await sleep(100);
    assert.ok(shown.some((r) => r.threadId === "t-group-new"), "brand-new thread from watched exact group surfaces while paused");
    assert.ok(!shown.some((r) => r.threadId === "t-alma-new"), "1:1 thread from Alma stays held back under Alma+Bo group watch");
    unwatchPersonWhilePaused("group:alma@example.org,bo@example.org");
    await sleep(100);
    assert.ok(!shown.some((r) => r.threadId === "t-group-new"), "stopping group watch removes watch-only group row");
    pass("Person and group watches surface matching new threads while paused and remove them on Stop");
  } finally {
    setMailLang("en");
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
