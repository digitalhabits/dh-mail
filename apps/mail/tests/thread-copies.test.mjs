/**
 * One row for a mail that came to two of our mailboxes — and every copy
 * behind the row when the row is acted on.
 *
 * The bug this guards: delete the row, only its own copy went, the other
 * copy took its place on the next refresh, and the reader deleted again —
 * by which time the selection had moved on to the next conversation.
 */

import assert from "node:assert/strict";

import {
  dedupeMessagesByRfcId,
  dedupeThreadsByTip,
  everyCopy,
  everyCopyOfEach,
  rowInMailboxes,
  rowStandsFor,
  threadKey,
} from "@/lib/mail/thread-copies";

const row = (account, threadId, tipId, lastAt, extra = {}) => ({
  account,
  threadId,
  tipId,
  lastAt,
  subject: "Kassevis af kataloger",
  fromName: "Sigrid Sten",
  fromEmail: "sigrid.sten@vaerksted.example",
  snippet: "",
  unread: false,
  ...extra,
});

/**
 * The same message in two mailboxes is one row, and the row remembers the
 * other. At the same time, the row stands for the copy whose mailbox and
 * thread sort first, whichever arrived first (newestFirst): arrival order
 * shuffled the list on every refresh (2026-10-19).
 */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, "team@a.example");
  assert.deepEqual(rows[0].alsoIn, [
    { account: "ulrik@a.example", threadId: "t-a" },
  ]);
}

/** Different messages are different rows, and carry no copies. */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("ulrik@a.example", "t-c", "<m2@x>", "2026-08-16T09:00:00Z"),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].alsoIn, undefined);
  assert.equal(rows[1].alsoIn, undefined);
}

/** Three mailboxes: the newest stands, both others are behind it. */
{
  const rows = dedupeThreadsByTip([
    row("c@a.example", "t-c", "<m1@x>", "2026-08-16T09:00:00Z"),
    row("a@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("b@a.example", "t-b", "<m1@x>", "2026-08-16T09:30:00Z"),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, "a@a.example");
  assert.deepEqual(
    rows[0].alsoIn.map(threadKey).sort(),
    ["b@a.example|t-b", "c@a.example|t-c"]
  );
}

/** Deduping again — a refresh over rows already deduped — does not double the copies. */
{
  const once = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  const twice = dedupeThreadsByTip([
    ...once,
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].alsoIn.length, 1);
}

/** What an action on the row acts on: the row's own copy first, then the rest. */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  const copies = everyCopy({ account: "ulrik@a.example", threadId: "t-a" }, rows);
  assert.deepEqual(copies, [
    { account: "ulrik@a.example", threadId: "t-a" },
    { account: "team@a.example", threadId: "t-b" },
  ]);
}

/** A thread the list has never heard of acts on itself alone. */
assert.deepEqual(
  everyCopy({ account: "x@a.example", threadId: "t-x" }, []),
  [{ account: "x@a.example", threadId: "t-x" }]
);

/** An undo record carries its own copies: everyCopy over the record alone finds them. */
{
  const record = {
    ...row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    alsoIn: [{ account: "team@a.example", threadId: "t-b" }],
  };
  assert.equal(everyCopy(record, [record]).length, 2);
}

/*
 * One bubble per message, however many copies the mailbox holds.
 *
 * Cc yourself on Outlook and Exchange keeps two items — Sent Items and the
 * Inbox — with one Message-ID between them. The conversation is queried
 * across the whole mailbox, so both came back and the thread drew the
 * message twice, side by side, both as outgoing. Gmail never did this, so
 * the same account read correctly on one provider and doubled on the other.
 */
{
  const sentCopy = { id: "AAA-sent", rfcMessageId: "<cc-self@mail.example>" };
  const inboxCopy = { id: "BBB-inbox", rfcMessageId: "<cc-self@mail.example>" };
  const reply = { id: "CCC", rfcMessageId: "<reply@mail.example>" };

  const kept = dedupeMessagesByRfcId([sentCopy, inboxCopy, reply]);
  assert.deepEqual(
    kept.map((m) => m.id),
    ["AAA-sent", "CCC"],
    "the two copies of one message collapse; the reply is untouched"
  );

  // Whichever copy came first stands for it, and the order of the rest holds.
  assert.deepEqual(
    dedupeMessagesByRfcId([inboxCopy, sentCopy, reply]).map((m) => m.id),
    ["BBB-inbox", "CCC"]
  );

  // Case and padding are the provider's business, not a different message.
  assert.equal(
    dedupeMessagesByRfcId([
      { id: "a", rfcMessageId: "<Cc-Self@Mail.Example>" },
      { id: "b", rfcMessageId: " <cc-self@mail.example> " },
    ]).length,
    1
  );
}

/*
 * A message with no Message-ID stands for itself.
 *
 * Folding those together by a missing key would hide real messages — the
 * one thing worse than showing one twice.
 */
{
  const kept = dedupeMessagesByRfcId([
    { id: "one" },
    { id: "two" },
    { id: "three", rfcMessageId: "" },
  ]);
  assert.deepEqual(kept.map((m) => m.id), ["one", "two", "three"]);
}

/**
 * The same person, the same first words, a minute apart. In two mailboxes
 * that is one message by two roads. In one mailbox it is a letter sent again,
 * corrected, and the reader must see both.
 */
{
  const words = "Dear all, here is the plan for the week. ".repeat(6);
  const mail = (id, minute, extra = {}) => ({
    id,
    rfcMessageId: `<${id}@mail.example>`,
    fromEmail: "bo@b.example",
    sentAt: `2026-08-16T10:0${minute}:00Z`,
    bodyText: words,
    ...extra,
  });
  const ids = (list) => dedupeMessagesByRfcId(list).map((m) => m.id);
  const there = { account: "team@a.example" };
  assert.deepEqual(ids([mail("a", 0), mail("a2", 1, there)]), ["a"], "two roads, one message");
  assert.deepEqual(ids([mail("a", 0), mail("b", 1, { bodyText: `${words} We meet at ten.` })]), ["a", "b"]);
  assert.deepEqual(ids([mail("a", 0), mail("b", 1, { attachments: [{ filename: "plan.pdf", size: 9 }] })]), ["a", "b"]);
  assert.deepEqual(ids([mail("a", 0), mail("b", 1)]), ["a"], "nothing differs");
  // Both letters came to both mailboxes: two are shown.
  const second = { bodyText: `${words} We meet at ten.` };
  assert.equal(ids([mail("a", 0), mail("a2", 0, there), mail("b", 1, second), mail("b2", 1, { ...second, ...there })]).length, 2);
}

/*
 * Which copy wins the row is a sort whose ties fall to fetch order, so
 * between two polls the same conversation's row can change key. Everything
 * that matches the open thread against the list has to survive that.
 */

/** A row stands for its own key and for every copy folded into it. */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  const kept = rows[0];
  assert.equal(rowStandsFor(kept, { account: "ulrik@a.example", threadId: "t-a" }), true);
  assert.equal(rowStandsFor(kept, { account: "team@a.example", threadId: "t-b" }), true);
  assert.equal(rowStandsFor(kept, { account: "ulrik@a.example", threadId: "t-x" }), false);
}

/** An action on the copy the row is NOT standing on still takes both. */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
    row("team@a.example", "t-b", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  // The reader opened the conversation when the row stood on t-a; a later
  // poll flipped the row to t-b. Deleting the open thread must reach the
  // row's copy too, or the row survives its own deletion.
  const folded = rows[0].alsoIn[0];
  const copies = everyCopy(folded, rows).map(threadKey);
  assert.deepEqual(copies.sort(), [
    "team@a.example|t-b",
    "ulrik@a.example|t-a",
  ].sort());
}

/** A thread the list has never held acts on itself alone, as before. */
{
  const rows = dedupeThreadsByTip([
    row("ulrik@a.example", "t-a", "<m1@x>", "2026-08-16T10:00:00Z"),
  ]);
  const copies = everyCopy(
    { account: "other@a.example", threadId: "t-z" },
    rows
  ).map(threadKey);
  assert.deepEqual(copies, ["other@a.example|t-z"]);
}

/**
 * Several rows at once, for "Delete forever" over a selection or over a
 * person's whole pile. A person can have written to a Gmail mailbox and to an
 * Outlook one, and one of those mails can have reached both.
 */
{
  const rows = dedupeThreadsByTip([
    // One mail, in a Gmail mailbox and in an Outlook one: one row.
    row("vera@gmail.example", "g-1", "<both@x>", "2026-08-16T10:00:00Z"),
    row("vera@outlook.example", "o-1", "<both@x>", "2026-08-16T10:00:00Z"),
    // One that came to Gmail only, and one that came to Outlook only.
    row("vera@gmail.example", "g-2", "<gmail-only@x>", "2026-08-15T10:00:00Z"),
    row("vera@outlook.example", "o-2", "<outlook-only@x>", "2026-08-14T10:00:00Z"),
  ]);
  assert.equal(rows.length, 3, "three rows on screen");

  const targets = everyCopyOfEach(rows, rows);
  assert.deepEqual(
    targets.map(threadKey).sort(),
    [
      threadKey({ account: "vera@gmail.example", threadId: "g-1" }),
      threadKey({ account: "vera@gmail.example", threadId: "g-2" }),
      threadKey({ account: "vera@outlook.example", threadId: "o-1" }),
      threadKey({ account: "vera@outlook.example", threadId: "o-2" }),
    ].sort(),
    "three rows are four conversations on two servers, and every one is named"
  );
  assert.ok(
    targets.every((t) => t.threadId.startsWith(t.account.includes("gmail") ? "g-" : "o-")),
    "each conversation keeps its own mailbox: a Gmail id is never sent to Outlook"
  );

  // Asked for by the copy the row is not standing on, and asked for twice.
  const folded = rows[0].alsoIn[0];
  const again = everyCopyOfEach([folded, rows[0], folded], rows);
  assert.equal(again.length, 2, "both copies, and neither of them twice");

  // A row with no copy is itself and nothing more.
  assert.deepEqual(everyCopyOfEach([rows[1]], rows), [
    { account: rows[1].account, threadId: rows[1].threadId },
  ]);
  assert.deepEqual(everyCopyOfEach([], rows), []);
}

/*
 * One message, two roads, two Message-IDs.
 *
 * A reply sent to one of our addresses and copied to another came in to two
 * mailboxes; a server on one road gave it a new Message-ID, so the thread
 * drew it twice. The same sender, the same first words (spacing aside) and
 * the same moment, within two minutes, make it one message.
 */
{
  const words = "Thanks, Ulrik - could you please send me an abstract for the session which is what students would be sent?";
  const exchange = {
    id: "exchange-copy",
    rfcMessageId: "<one-road@exchange.example>",
    fromEmail: "Tutor@College.example",
    sentAt: "2026-12-03T09:17:41.000Z",
    bodyText: words.replace(/ /g, "\r\n  "),
  };
  const gmail = {
    id: "gmail-copy",
    rfcMessageId: "<other-road@outlook.example>",
    fromEmail: "tutor@college.example",
    sentAt: "2026-12-03T09:17:36.000Z",
    bodyText: words,
  };
  assert.deepEqual(
    dedupeMessagesByRfcId([gmail, exchange]).map((m) => m.id),
    ["gmail-copy"],
    "two copies of one message with two Message-IDs are one bubble"
  );

  // The same words a day apart are two messages: a reminder, sent again.
  assert.equal(
    dedupeMessagesByRfcId([gmail, { ...exchange, sentAt: "2026-12-04T09:17:41.000Z" }]).length,
    2
  );
  // Somebody else saying the same thing is somebody else.
  assert.equal(
    dedupeMessagesByRfcId([gmail, { ...exchange, fromEmail: "other@college.example" }]).length,
    2
  );
  // A short "Thanks!" from one person twice in a minute is not enough to go on.
  assert.equal(
    dedupeMessagesByRfcId([
      { ...gmail, bodyText: "Thanks!" },
      { ...exchange, bodyText: "Thanks!" },
    ]).length,
    2
  );
}

/**
 * A mailbox's tab shows a conversation whose row is another mailbox's.
 *
 * The bug this guards (2026-12-10): a mail to the shared mailbox, forwarded
 * from there to the reader's own address. The forward is the newest message
 * of both threads, so the list held one row, the own mailbox's. The shared
 * mailbox's tab kept rows by the row's own mailbox only, so the mail was in
 * that inbox and not in its list.
 */
{
  const [kept] = dedupeThreadsByTip([
    row("team@a.example", "t-team", "<fwd@x>", "2026-12-03T17:13:36Z", { unread: true }),
    row("ulla@a.example", "t-own", "<fwd@x>", "2026-12-03T17:13:51Z"),
  ]);
  assert.equal(kept.account, "ulla@a.example", "the newer copy has the row");
  const only = (...emails) => (account) => emails.includes(account.toLowerCase());

  // Its own mailbox's tab, and All: the row as it is, the same object.
  assert.equal(rowInMailboxes(kept, only("ulla@a.example")), kept);
  assert.equal(rowInMailboxes(kept, only("ulla@a.example", "team@a.example")), kept);

  // The other mailbox's tab: the same conversation, as that mailbox's copy.
  const inTeam = rowInMailboxes(kept, only("team@a.example"));
  assert.ok(inTeam, "the shared mailbox's tab shows the conversation");
  assert.equal(inTeam.account, "team@a.example");
  assert.equal(inTeam.threadId, "t-team", "a click opens the copy in this mailbox");
  assert.equal(inTeam.subject, kept.subject);
  assert.equal(inTeam.unread, true, "what the copies say together stays on the row");
  assert.deepEqual(inTeam.alsoIn, [{ account: "ulla@a.example", threadId: "t-own" }], "the row's first mailbox is a copy now");
  assert.deepEqual(
    everyCopy(inTeam, [kept]).map(threadKey).sort(),
    everyCopy(kept, [kept]).map(threadKey).sort(),
    "an action on either row reaches the same copies, through the list's own row"
  );
  assert.equal(rowInMailboxes(kept, only("team@a.example")), inTeam, "the same object on the next render");

  // A tab of a mailbox that has no copy: no row.
  assert.equal(rowInMailboxes(kept, only("other@a.example")), null);
  // A row with no copies in a tab that is not its own: no row.
  const alone = row("ulla@a.example", "t-x", "<m9@x>", "2026-12-03T10:00:00Z");
  assert.equal(rowInMailboxes(alone, only("team@a.example")), null);
  assert.equal(rowInMailboxes(alone, only("ulla@a.example")), alone);
}
