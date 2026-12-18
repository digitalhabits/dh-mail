/**
 * Per-thread "Let replies through while paused" state, cut-off exemption,
 * reply surfacing, and pending-watch resolution. All addresses are invented.
 */

import {
  WATCH_TTL_MS,
  accountHasPauseControl,
  isPersonWatchedWhilePaused,
  isThreadSummaryWatchedByPerson,
  isThreadWatchedWhilePaused,
  listPausedPersonWatches,
  listPausedWatches,
  pendingWatchesFor,
  personWatchSearchQuery,
  resetPausedWatchesCache,
  resolvePendingWatch,
  togglePersonWatchWhilePaused,
  toggleThreadWatchWhilePaused,
  unwatchAccount,
  unwatchPersonWhilePaused,
  unwatchThreadWhilePaused,
  watchPersonWhilePaused,
  watchThreadWhilePaused,
  watchedThreadIdsFor,
} from "@/lib/mail/pause-watch";
import { pauseCutOff, pauseCutOffForThread } from "@/lib/mail/pause-cut-off";
import {
  hasNewerWatchedActivity,
  matchPendingWatch,
  rollbackWatchedRow,
  summaryFromWatchedDetail,
  withWatchedRows,
} from "@/lib/mail/pause-watch-sync";
import {
  DEFAULT_WATCH_WORDS,
  effectiveWatchWordsFor,
  readPauseState,
  watchWordsForPrompt,
} from "@/lib/mail/quiet-hours";
import { detailWithoutHeldBack } from "@/lib/mail/local-thread";
import {
  MAIL_LAST_LIVE_READ_KEY,
  MAIL_PAUSE_KEY,
  MAIL_PAUSE_PEOPLE_WATCH_KEY,
  MAIL_PAUSE_WATCH_KEY,
} from "@/lib/mail/storage-keys";
import { storedExchangeOwnAddresses } from "@/lib/mail/exchange-own-addresses";
import { setMailStore } from "@/lib/mail/store";
import { check, suite } from "./harness.mjs";

const ME = "vera@mail.test";
const OTHER = "bo@mail.test";

function installMemoryStorage() {
  const map = new Map();
  const listeners = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    },
    addEventListener: (name, fn) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener: (name, fn) => {
      const list = listeners.get(name) ?? [];
      listeners.set(name, list.filter((f) => f !== fn));
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };
  return map;
}

const makeRow = (account, threadId, lastAt, extra = {}) => ({
  account,
  threadId,
  subject: `Subject ${threadId}`,
  fromName: "Sam Writer",
  fromEmail: "sam@example.org",
  snippet: "Old snippet",
  lastAt: new Date(lastAt).toISOString(),
  unread: false,
  messageCount: 1,
  tab: "people",
  ...extra,
});

const makeDetail = (account, threadId, messages, subject = `Subject ${threadId}`) => ({
  account,
  threadId,
  subject,
  hasOlder: false,
  hasNewer: false,
  reply: {
    to: ["sam@example.org"],
    allTo: ["sam@example.org"],
    allCc: [],
    subject: `Re: ${subject}`,
    inReplyTo: "",
    references: "",
  },
  messages,
});

suite(async () => {
  installMemoryStorage();
  resetPausedWatchesCache();

  const now = Date.parse("2026-10-27T10:00:00Z");
  const cut = Date.parse("2026-10-27T08:00:00Z");

  // 1. Watch state CRUD, toggle, expiry, account removal.
  watchThreadWhilePaused({ account: ME, threadId: "t-essay", now });
  check("watched thread is recognized case-insensitively", isThreadWatchedWhilePaused("Vera@Mail.test", "t-essay", now));
  check("sibling thread stays unwatched", !isThreadWatchedWhilePaused(ME, "t-other", now));
  check("watchedThreadIdsFor returns only resolved ids for that mailbox", watchedThreadIdsFor(ME, now).join(",") === "t-essay");

  // Toggle off and back on.
  const afterOff = toggleThreadWatchWhilePaused(ME, "t-essay", now);
  check("toggle turns an active watch off", afterOff === false && !isThreadWatchedWhilePaused(ME, "t-essay", now));
  const afterOn = toggleThreadWatchWhilePaused(ME, "t-essay", now);
  check("toggle turns an inactive watch on", afterOn === true && isThreadWatchedWhilePaused(ME, "t-essay", now));

  // Expiry check on a separate thread (lazy prune at future timestamp).
  watchThreadWhilePaused({ account: ME, threadId: "t-expiring", now });
  check("watch expires automatically after WATCH_TTL_MS", !isThreadWatchedWhilePaused(ME, "t-expiring", now + WATCH_TTL_MS + 1));
  // Re-add t-essay since the future-time check pruned all entries created at `now`.
  watchThreadWhilePaused({ account: ME, threadId: "t-essay", now });

  // 2. Cut-off exemption via pauseCutOffForThread.
  window.localStorage.setItem(
    MAIL_PAUSE_KEY,
    JSON.stringify({ pausedUntil: now + 3_600_000, quietHours: [] })
  );
  window.localStorage.setItem(
    MAIL_LAST_LIVE_READ_KEY,
    JSON.stringify({ [ME]: cut, [OTHER]: cut })
  );
  check("ordinary pauseCutOff still cuts off the paused mailbox", pauseCutOff(ME, new Date(now)) === cut);
  check(
    "pauseCutOffForThread returns null for the watched thread",
    pauseCutOffForThread(ME, "t-essay", new Date(now)) === null
  );
  check(
    "pauseCutOffForThread keeps the cut-off for unwatched threads in the same mailbox",
    pauseCutOffForThread(ME, "t-other", new Date(now)) === cut
  );

  // 3. accountHasPauseControl detects active pause or schedule, quiet otherwise.
  check(
    "accountHasPauseControl is true when paused",
    accountHasPauseControl({ pausedUntil: now + 3_600_000, quietHours: [] }, ME, new Date(now))
  );
  check(
    "accountHasPauseControl is true when quiet hours are configured",
    accountHasPauseControl(
      { quietHours: [{ id: "night", days: [1, 2, 3, 4, 5], start: "22:00", end: "08:00" }] },
      ME,
      new Date(now)
    )
  );
  check(
    "accountHasPauseControl is false when mailbox has neither pause nor schedule",
    !accountHasPauseControl({ quietHours: [] }, ME, new Date(now))
  );

  // 4. Pending watch resolution (Exchange/Outlook/SMTP newly sent emails).
  const pending = watchThreadWhilePaused({
    account: ME,
    rfcMessageId: "<out-1@mail.test>",
    subject: "Re: Seminar paper",
    to: ["sam@example.org"],
    now,
  });
  check("pending watch appears in pendingWatchesFor", pendingWatchesFor(ME, now).length === 1);
  check(
    "matchPendingWatch matches by rfcMessageId",
    matchPendingWatch(pending, {
      subject: "Seminar paper",
      lastAt: new Date(now + 2_000).toISOString(),
      messages: [
        {
          id: "m1",
          fromName: "Vera",
          fromEmail: ME,
          toEmails: ["sam@example.org"],
          ccEmails: [],
          sentAt: new Date(now + 2_000).toISOString(),
          snippet: "Please send your draft.",
          bodyText: "Please send your draft.",
          own: true,
          rfcMessageId: "<out-1@mail.test>",
        },
      ],
    })
  );
  check(
    "matchPendingWatch falls back to normalized subject and recipient",
    matchPendingWatch(
      { ...pending, rfcMessageId: undefined },
      {
        subject: "Re: Seminar paper",
        lastAt: new Date(now + 5_000).toISOString(),
        messages: [
          {
            id: "m2",
            fromName: "Vera",
            fromEmail: ME,
            toEmails: ["Sam <sam@example.org>"],
            ccEmails: [],
            sentAt: new Date(now + 5_000).toISOString(),
            snippet: "Please send your draft.",
            bodyText: "Please send your draft.",
            own: true,
          },
        ],
      }
    )
  );
  resolvePendingWatch(pending.id, "t-seminar", now);
  check("resolved pending watch becomes an active threadId watch", isThreadWatchedWhilePaused(ME, "t-seminar", now));
  check("pending list is empty once resolved", pendingWatchesFor(ME, now).length === 0);

  // 5. Reply surfacing helpers: hasNewerWatchedActivity, summaryFromWatchedDetail, withWatchedRows.
  const watchEntry = listPausedWatches(now).find((w) => w.threadId === "t-essay");
  const detailBefore = makeDetail(ME, "t-essay", [
    {
      id: "m-1",
      fromName: "Vera",
      fromEmail: ME,
      toEmails: ["sam@example.org"],
      ccEmails: [],
      sentAt: new Date(cut - 60_000).toISOString(),
      snippet: "Send it tonight",
      bodyText: "Send it tonight",
      own: true,
      unread: false,
    },
  ]);
  const existingRow = makeRow(ME, "t-essay", cut - 60_000);
  check(
    "unanswered sent-only watched thread does not surface into inbox",
    !hasNewerWatchedActivity(detailBefore, undefined, watchEntry, cut)
  );

  const replyAt = cut + 30 * 60_000;
  const detailWithReply = makeDetail(ME, "t-essay", [
    ...detailBefore.messages,
    {
      id: "m-2",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(replyAt).toISOString(),
      snippet: "Attached is my assignment.",
      bodyText: "Attached is my assignment.",
      own: false,
      unread: true,
    },
  ]);
  check(
    "incoming reply after cut-off triggers watched activity on existing row",
    hasNewerWatchedActivity(detailWithReply, existingRow, watchEntry, cut)
  );
  check(
    "incoming reply after cut-off also triggers watched activity on archived/absent row",
    hasNewerWatchedActivity(detailWithReply, undefined, watchEntry, cut)
  );
  const summary = summaryFromWatchedDetail(detailWithReply, existingRow);
  check(
    "summaryFromWatchedDetail captures newest sender, snippet, count, and unread flag",
    summary?.fromEmail === "sam@example.org" &&
      summary?.snippet === "Attached is my assignment." &&
      summary?.messageCount === 2 &&
      summary?.unread === true
  );

  const list = [
    makeRow(ME, "t-other", cut - 10_000),
    existingRow,
  ];
  const merged = withWatchedRows(list, [summary]);
  check(
    "withWatchedRows replaces the updated thread and sorts it to the top",
    merged.length === 2 && merged[0].threadId === "t-essay" && merged[0].snippet === "Attached is my assignment."
  );

  // 6. Cleanup: unwatchThreadWhilePaused and unwatchAccount.
  unwatchThreadWhilePaused(ME, "t-essay");
  check("unwatchThreadWhilePaused removes only that thread", !isThreadWatchedWhilePaused(ME, "t-essay", now) && isThreadWatchedWhilePaused(ME, "t-seminar", now));
  watchThreadWhilePaused({ account: OTHER, threadId: "t-bo", now });
  unwatchAccount(ME);
  check("unwatchAccount drops watches for that mailbox and keeps others", !isThreadWatchedWhilePaused(ME, "t-seminar", now) && isThreadWatchedWhilePaused(OTHER, "t-bo", now));

  // 7. Single-thread pause friction defaults, overrides, round-trip, and pause-only gating.
  const quietNoFriction = readPauseState({ pausedUntil: now + 3_600_000, quietHours: [] });
  check("with no inbox friction, single-thread friction defaults to 0", effectiveWatchWordsFor(quietNoFriction, ME) === 0);

  const heavyPause = readPauseState({ pausedUntil: now + 3_600_000, quietHours: [], unpauseWords: 60 });
  check(
    "with heavy inbox friction, single-thread friction defaults to DEFAULT_WATCH_WORDS",
    effectiveWatchWordsFor(heavyPause, ME) === DEFAULT_WATCH_WORDS
  );
  check(
    "watchWordsForPrompt returns default words while paused",
    watchWordsForPrompt(heavyPause, ME, new Date(now)) === DEFAULT_WATCH_WORDS
  );
  check(
    "watchWordsForPrompt returns 0 when not paused (planning ahead is free)",
    watchWordsForPrompt(heavyPause, ME, new Date(now + 4_000_000)) === 0
  );

  const smallPause = readPauseState({ pausedUntil: now + 3_600_000, quietHours: [], unpauseWords: 3 });
  check(
    "default single-thread friction caps at main unpauseWords when main < 5",
    effectiveWatchWordsFor(smallPause, ME) === 3
  );

  const customState = readPauseState({
    pausedUntil: now + 3_600_000,
    quietHours: [],
    unpauseWords: 60,
    watchWords: "same",
    accounts: {
      [ME]: { watchWords: 10 },
      [OTHER]: { watchWords: 0 },
    },
  });
  check("per-account explicit watchWords (10) overrides global setting", effectiveWatchWordsFor(customState, ME) === 10);
  check("per-account explicit watchWords (0 / Off) turns off thread friction", effectiveWatchWordsFor(customState, OTHER) === 0);
  check("global watchWords 'same' uses full inbox friction for other accounts", effectiveWatchWordsFor(customState, "third@mail.test") === 60);

  // 8. Regression checks for watched row rules (3a-3d).
  // 3a: An archived watched thread must not bounce back until a message arrives AFTER archivedAt.
  const archivedAt = replyAt + 5 * 60_000;
  const archivedWatch = { ...watchEntry, archivedAt };
  check(
    "3a: archived watched thread does not surface again for an already-seen reply",
    !hasNewerWatchedActivity(detailWithReply, undefined, archivedWatch, cut)
  );
  const detailAfterArchive = makeDetail(ME, "t-essay", [
    ...detailWithReply.messages,
    {
      id: "m-3",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(archivedAt + 60_000).toISOString(),
      snippet: "One more question",
      bodyText: "One more question",
      own: false,
      unread: true,
    },
  ]);
  check(
    "3a: archived watched thread comes back when a reply arrives after archivedAt",
    hasNewerWatchedActivity(detailAfterArchive, undefined, archivedWatch, cut)
  );

  // 3b: summaryFromWatchedDetail must follow message unread flags (all read => unread: false, even on count mismatch).
  const allReadDetail = makeDetail(ME, "t-read", [
    {
      id: "mr-1",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(cut - 60_000).toISOString(),
      snippet: "First",
      bodyText: "First",
      own: false,
      unread: false,
    },
    {
      id: "mr-2",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(replyAt).toISOString(),
      snippet: "Already read on phone",
      bodyText: "Already read on phone",
      own: false,
      unread: false,
    },
  ]);
  const staleUnreadRow = makeRow(ME, "t-read", cut - 60_000, { unread: true, messageCount: 1 });
  const readSummary = summaryFromWatchedDetail(allReadDetail, staleUnreadRow);
  check(
    "3b: summaryFromWatchedDetail marks row read when all messages are read even if count grew",
    readSummary?.unread === false
  );

  // 3c: Only mail sent from this mailbox itself counts as own; a reply from another own/org address must surface.
  const otherOwnReplyDetail = makeDetail(ME, "t-other-own", [
    {
      id: "mo-1",
      fromName: "Vera",
      fromEmail: ME,
      toEmails: [OTHER],
      ccEmails: [],
      sentAt: new Date(cut - 60_000).toISOString(),
      snippet: "Checking in",
      bodyText: "Checking in",
      own: true,
      unread: false,
    },
    {
      id: "mo-2",
      fromName: "Colleague / Other Address",
      fromEmail: OTHER,
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(replyAt).toISOString(),
      snippet: "Reply from another own or colleague address",
      bodyText: "Reply from another own or colleague address",
      own: true,
      unread: true,
    },
  ]);
  check(
    "3c: reply from another own or org address brings a missing watched thread back",
    hasNewerWatchedActivity(otherOwnReplyDetail, undefined, watchEntry, cut)
  );

  // 3d: matchPendingWatch fallback must require recipient match AND short time window (must not match stale/other-recipient Sent thread).
  const strictPending = {
    id: "pw-strict",
    account: ME,
    rfcMessageId: "<strict-1@mail.test>",
    subject: "seminar paper",
    to: ["sam@example.org"],
    addedAt: now,
    expiresAt: now + WATCH_TTL_MS,
  };
  check(
    "3d: matchPendingWatch rejects same-subject Sent thread sent hours later",
    !matchPendingWatch(strictPending, {
      subject: "Seminar paper",
      lastAt: new Date(now + 4 * 60 * 60_000).toISOString(),
      messages: [
        {
          rfcMessageId: "<other-1@mail.test>",
          fromEmail: ME,
          toEmails: ["sam@example.org"],
          sentAt: new Date(now + 4 * 60 * 60_000).toISOString(),
        },
      ],
    })
  );
  check(
    "3d: matchPendingWatch rejects same-subject Sent thread to a different recipient",
    !matchPendingWatch(strictPending, {
      subject: "Seminar paper",
      lastAt: new Date(now + 5_000).toISOString(),
      messages: [
        {
          rfcMessageId: "<other-2@mail.test>",
          fromEmail: ME,
          toEmails: ["lin@example.org"],
          sentAt: new Date(now + 5_000).toISOString(),
        },
      ],
    })
  );
  check(
    "3d: matchPendingWatch rejects same-subject fallback when candidate has no messages/recipients",
    !matchPendingWatch(strictPending, {
      subject: "Seminar paper",
      lastAt: new Date(now + 5_000).toISOString(),
      messages: [],
    })
  );

  // Item 2: Cross-mailbox reply merged from reader's unpaused other address must still be held back in paused mailbox.
  const liveNow = Date.now();
  const liveCut = liveNow - 120_000;
  const liveReplyAt = liveNow - 30_000;
  window.localStorage.setItem(
    MAIL_PAUSE_KEY,
    JSON.stringify({
      quietHours: [],
      accounts: { [ME]: { pausedUntil: liveNow + 3_600_000 } },
    })
  );
  window.localStorage.setItem(MAIL_LAST_LIVE_READ_KEY, JSON.stringify({ [ME]: liveCut }));
  const crossMailboxDetail = makeDetail(ME, "t-cross-held", [
    {
      id: "mc-1",
      account: ME,
      fromName: "Vera Work",
      fromEmail: ME,
      toEmails: [OTHER],
      ccEmails: [],
      sentAt: new Date(liveCut - 60_000).toISOString(),
      snippet: "Before pause",
      bodyText: "Before pause",
      own: true,
      unread: false,
    },
    {
      id: "mc-2",
      account: OTHER,
      fromName: "Vera Personal",
      fromEmail: OTHER,
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(liveReplyAt).toISOString(),
      snippet: "Held-back reply from other unpaused mailbox",
      bodyText: "Held-back reply from other unpaused mailbox",
      own: true,
      unread: true,
    },
  ]);
  const trimmedCross = detailWithoutHeldBack(crossMailboxDetail);
  check(
    "Item 2: detailWithoutHeldBack drops post-cut-off reply merged from reader's other unpaused mailbox",
    trimmedCross.held === 1 && trimmedCross.detail.messages.length === 1 && trimmedCross.detail.messages[0].id === "mc-1"
  );

  // Item 1: rollbackWatchedRow rebuilds pre-cut-off row (subject, count, snippet, unread) and drops watch-only rows.
  const watchedRepliedDetail = makeDetail(ME, "t-roll", [
    {
      id: "r1",
      subject: "Original subject",
      fromName: "Vera Work",
      fromEmail: ME,
      toEmails: ["sam@example.org"],
      ccEmails: [],
      sentAt: new Date(liveCut - 60_000).toISOString(),
      snippet: "Before pause text",
      bodyText: "Before pause text",
      own: true,
      unread: false,
    },
    {
      id: "r2",
      subject: "Re: Original subject",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(liveReplyAt).toISOString(),
      snippet: "Held-back reply text",
      bodyText: "Held-back reply text",
      own: false,
      unread: true,
    },
  ]);
  watchedRepliedDetail.subject = "Re: Original subject";
  const inflatedRow = makeRow(ME, "t-roll", liveReplyAt, {
    subject: "Re: Original subject",
    snippet: "Held-back reply text",
    messageCount: 2,
    unread: true,
  });
  const rolledBack = rollbackWatchedRow(watchedRepliedDetail, inflatedRow, false);
  check(
    "Item 1: rollbackWatchedRow restores pre-cut-off subject, count, snippet, time, and read state",
    rolledBack !== null &&
      rolledBack.subject === "Original subject" &&
      rolledBack.messageCount === 1 &&
      rolledBack.snippet === "Before pause text" &&
      rolledBack.unread === false
  );
  const onlyAfterCut = makeDetail(ME, "t-post-only", [
    {
      id: "p1",
      subject: "Arrived during pause",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [ME],
      ccEmails: [],
      sentAt: new Date(liveReplyAt).toISOString(),
      snippet: "Only after cut-off",
      bodyText: "Only after cut-off",
      own: false,
      unread: true,
    },
  ]);
  check(
    "Item 1: rollbackWatchedRow drops a conversation that has no messages under the cut-off",
    rollbackWatchedRow(onlyAfterCut, makeRow(ME, "t-post-only", liveReplyAt), false) === null
  );
  check(
    "Item 1: rollbackWatchedRow drops a row that was only in Inbox because of the watch",
    rollbackWatchedRow(watchedRepliedDetail, inflatedRow, true) === null
  );
  window.localStorage.removeItem(MAIL_PAUSE_WATCH_KEY);

  // 8. Person and group pause watches: CRUD, expiry, exact matching, and detail exemption.
  const personWatch = watchPersonWhilePaused({
    key: "alma@example.org",
    name: "Alma Lind",
    isGroup: false,
    emails: ["Alma@Example.org"],
    now,
  });
  check("watchPersonWhilePaused stores normalized person watch", personWatch !== null && isPersonWatchedWhilePaused("alma@example.org", now));
  check(
    "personWatchSearchQuery formats from: query",
    personWatchSearchQuery({ emails: ["alma@example.org", "bo@example.org"] }) ===
      "from:alma@example.org OR from:bo@example.org"
  );
  check(
    "single-person watch matches 1:1 thread with that person",
    isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-p1", liveReplyAt, {
        fromName: "Alma Lind",
        fromEmail: "alma@example.org",
        externalParticipants: [{ name: "Alma Lind", email: "alma@example.org" }],
      }),
      now
    )
  );
  check(
    "single-person watch matches group thread when watched person is the sender",
    isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-p2", liveReplyAt, {
        fromName: "Alma Lind",
        fromEmail: "alma@example.org",
        externalParticipants: [
          { name: "Alma Lind", email: "alma@example.org" },
          { name: "Bo Holm", email: "bo@example.org" },
        ],
      }),
      now
    )
  );
  check(
    "single-person watch does not match group thread sent by someone else when person is only CC'd",
    !isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-p3", liveReplyAt, {
        fromName: "Bo Holm",
        fromEmail: "bo@example.org",
        externalParticipants: [
          { name: "Bo Holm", email: "bo@example.org" },
          { name: "Alma Lind", email: "alma@example.org" },
        ],
      }),
      now
    )
  );
  check(
    "detailWithoutHeldBack allows post-cut-off message from single-watched person on CC thread while holding back unwatched sender",
    (() => {
      const mixed = makeDetail(ME, "t-mixed-person", [
        {
          id: "mp-alma",
          fromName: "Alma Lind",
          fromEmail: "alma@example.org",
          toEmails: [ME, "bo@example.org"],
          ccEmails: [],
          sentAt: new Date(liveReplyAt).toISOString(),
          snippet: "Alma note",
          bodyText: "Alma note",
          own: false,
          unread: true,
        },
        {
          id: "mp-bo",
          fromName: "Bo Holm",
          fromEmail: "bo@example.org",
          toEmails: [ME, "alma@example.org"],
          ccEmails: [],
          sentAt: new Date(liveReplyAt + 60_000).toISOString(),
          snippet: "Bo reply",
          bodyText: "Bo reply",
          own: false,
          unread: true,
        },
      ]);
      // Use real-time pause so detailWithoutHeldBack sees the pause as active.
      const realNow = Date.now();
      window.localStorage.setItem(MAIL_PAUSE_KEY, JSON.stringify({ pausedUntil: realNow + 3_600_000, quietHours: [] }));
      window.localStorage.setItem(MAIL_LAST_LIVE_READ_KEY, JSON.stringify({ [ME]: realNow - 60_000 }));
      watchPersonWhilePaused({ key: "alma@example.org", name: "Alma Lind", isGroup: false, emails: ["alma@example.org"], now: realNow });
      const liveMixed = {
        ...mixed,
        messages: mixed.messages.map((m, idx) => ({
          ...m,
          sentAt: new Date(realNow + (idx + 1) * 1_000).toISOString(),
        })),
      };
      const out = detailWithoutHeldBack(liveMixed);
      return out.detail.messages.length === 1 && out.detail.messages[0].id === "mp-alma" && out.held === 1;
    })()
  );

  // Group watch matches only the exact combination of external participants.
  unwatchPersonWhilePaused("alma@example.org");
  check("unwatchPersonWhilePaused clears person watch", !isPersonWatchedWhilePaused("alma@example.org"));
  watchPersonWhilePaused({
    key: "group:alma@example.org,bo@example.org",
    name: "Alma Lind, Bo Holm",
    isGroup: true,
    emails: ["bo@example.org", "alma@example.org"],
    now,
  });
  check(
    "group watch matches exact external participant set regardless of sender",
    isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-g1", liveReplyAt, {
        fromName: "Bo Holm",
        fromEmail: "bo@example.org",
        externalParticipants: [
          { name: "Bo Holm", email: "bo@example.org" },
          { name: "Alma Lind", email: "alma@example.org" },
        ],
      }),
      now
    )
  );
  check(
    "group watch does not match 1:1 thread with only one member",
    !isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-g2", liveReplyAt, {
        fromName: "Alma Lind",
        fromEmail: "alma@example.org",
        externalParticipants: [{ name: "Alma Lind", email: "alma@example.org" }],
      }),
      now
    )
  );
  check(
    "group watch does not match larger group with extra member",
    !isThreadSummaryWatchedByPerson(
      makeRow(ME, "t-g3", liveReplyAt, {
        fromName: "Alma Lind",
        fromEmail: "alma@example.org",
        externalParticipants: [
          { name: "Alma Lind", email: "alma@example.org" },
          { name: "Bo Holm", email: "bo@example.org" },
          { name: "Cam Park", email: "cam@example.org" },
        ],
      }),
      now
    )
  );
  check(
    "person/group watch expires after WATCH_TTL_MS",
    listPausedPersonWatches(now + WATCH_TTL_MS + 1).length === 0
  );
  const toggledOn = togglePersonWatchWhilePaused({
    key: "cam@example.org",
    name: "Cam Park",
    isGroup: false,
    emails: ["cam@example.org"],
    now,
  });
  const toggledOff = togglePersonWatchWhilePaused({
    key: "cam@example.org",
    name: "Cam Park",
    isGroup: false,
    emails: ["cam@example.org"],
    now,
  });
  check("togglePersonWatchWhilePaused toggles on then off", toggledOn === true && toggledOff === false);
  window.localStorage.removeItem(MAIL_PAUSE_PEOPLE_WATCH_KEY);

  // 10. Exchange send-as aliases and Gmail dot/+tag variants count as this mailbox.
  const EX_ACCOUNT = "abc123@dept.uni.example";
  const EX_ALIAS = "kim.example@dept.uni.example";
  const settings = new Map([
    ["mail_exchange_own_addresses", JSON.stringify({ [EX_ACCOUNT]: [EX_ALIAS, EX_ACCOUNT] })],
  ]);
  setMailStore({
    settings: {
      get: async (key) => settings.get(key) ?? null,
      set: async (key, value) => {
        settings.set(key, value);
      },
    },
  });
  await storedExchangeOwnAddresses([EX_ACCOUNT]);

  const exWatch = {
    id: "pw-ex-alias",
    account: EX_ACCOUNT,
    threadId: "t-ex-alias",
    addedAt: now,
    expiresAt: now + WATCH_TTL_MS,
  };
  const exSentOnly = makeDetail(EX_ACCOUNT, "t-ex-alias", [
    {
      id: "ex-m1",
      fromName: "Kim Example",
      fromEmail: EX_ALIAS,
      toEmails: ["sam@example.org"],
      ccEmails: [],
      sentAt: new Date(now + 2_000).toISOString(),
      snippet: "Testing watch while paused",
      bodyText: "Testing watch while paused",
      own: true,
      unread: false,
    },
  ]);
  check(
    "unanswered sent-only watched thread from an Exchange alias does not surface into paused inbox",
    !hasNewerWatchedActivity(exSentOnly, undefined, exWatch, cut)
  );
  const exArchivedWatch = { ...exWatch, archivedAt: now + 10_000 };
  const exArchivedFollowUp = makeDetail(EX_ACCOUNT, "t-ex-alias", [
    ...exSentOnly.messages,
    {
      id: "ex-m2",
      fromName: "Kim Example",
      fromEmail: EX_ALIAS,
      toEmails: ["sam@example.org"],
      ccEmails: [],
      sentAt: new Date(now + 20_000).toISOString(),
      snippet: "One more note",
      bodyText: "One more note",
      own: true,
      unread: false,
    },
  ]);
  check(
    "archived watched thread does not bounce back when the Exchange alias sends a follow-up",
    !hasNewerWatchedActivity(exArchivedFollowUp, undefined, exArchivedWatch, cut)
  );
  const exWithExternalReply = makeDetail(EX_ACCOUNT, "t-ex-alias", [
    ...exSentOnly.messages,
    {
      id: "ex-m3",
      fromName: "Sam Writer",
      fromEmail: "sam@example.org",
      toEmails: [EX_ALIAS],
      ccEmails: [],
      sentAt: new Date(now + 30_000).toISOString(),
      snippet: "Got it, thanks",
      bodyText: "Got it, thanks",
      own: false,
      unread: true,
    },
  ]);
  check(
    "external reply to an Exchange alias watched thread surfaces into paused inbox",
    hasNewerWatchedActivity(exWithExternalReply, undefined, exWatch, cut)
  );
  const exSummary = summaryFromWatchedDetail(exWithExternalReply);
  check(
    "summaryFromWatchedDetail marks Exchange alias thread fromMe and keeps external counterpart",
    exSummary?.fromMe === true &&
      exSummary?.fromEmail === "sam@example.org" &&
      exSummary?.externalParticipants.length === 1 &&
      exSummary?.externalParticipants[0].email === "sam@example.org",
    JSON.stringify(exSummary)
  );

  // Gmail dot / +tag normalization for the same mailbox.
  const GMAIL_ACCOUNT = "vera.smith@gmail.com";
  const gmailWatch = {
    id: "pw-gmail-tag",
    account: GMAIL_ACCOUNT,
    threadId: "t-gmail-tag",
    addedAt: now,
    expiresAt: now + WATCH_TTL_MS,
  };
  const gmailAliasSent = makeDetail(GMAIL_ACCOUNT, "t-gmail-tag", [
    {
      id: "gm-1",
      fromName: "Vera Smith",
      fromEmail: "verasmith+work@gmail.com",
      toEmails: ["sam@example.org"],
      ccEmails: [],
      sentAt: new Date(now + 2_000).toISOString(),
      snippet: "Sent from dot/+tag variant",
      bodyText: "Sent from dot/+tag variant",
      own: true,
      unread: false,
    },
  ]);
  check(
    "unanswered sent-only watched thread from Gmail dot/+tag variant does not surface",
    !hasNewerWatchedActivity(gmailAliasSent, undefined, gmailWatch, cut)
  );

  await storedExchangeOwnAddresses([]);
});
