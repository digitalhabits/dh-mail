/**
 * One row per conversation, whichever of our mailboxes it came to.
 *
 * A mail cc'd to two of the reader's addresses arrives twice, once in each
 * mailbox, and the list would show it twice. It is one conversation to the
 * reader, so it is one row: the newest copy stands for it, and the others
 * are folded in — remembered on the row as `alsoIn`, so that whatever is
 * done to the row can be done to every copy. Deleting only the row's own
 * copy left the other to take its place on the next refresh, the same
 * subject in the same spot; the reader deleted again, and by then the
 * selection had moved on to a conversation they never meant to touch.
 *
 * No React in here, so a test can read it.
 */

import { baseSubject } from "@/lib/mail/reply-subject";
import type { MailThreadSummary } from "@/lib/mail/types";

export type ThreadRef = { account: string; threadId: string };

export function threadKey(t: ThreadRef): string {
  // The mailbox in lower case: a row's account comes from the store and
  // the open thread's from wherever it was opened, and a key that differs
  // only in case is a row that survives its own deletion.
  return `${t.account.toLowerCase()}|${t.threadId}`;
}

/**
 * The list's order: newest first, and conversations of the same second in
 * a fixed order, by mailbox and thread.
 *
 * Mail sent in a batch shares a second. Without a fixed order, each refresh
 * puts those rows in the order that the mailboxes answer. Then after every
 * archive the rows below swap places, and the next one to open is not the
 * one below.
 */
export function newestFirst(a: ThreadRef & { lastAt: string }, b: ThreadRef & { lastAt: string }): number {
  const byTime = Date.parse(b.lastAt) - Date.parse(a.lastAt);
  if (byTime) return byTime;
  const ka = threadKey(a);
  const kb = threadKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Collapse cc'd copies of the same conversation across mailboxes, mirroring
 * the server's unified dedupe: newest-first, first copy wins the row, any
 * copy being unread / carrying an invite marks the kept row.
 */
export function dedupeThreadsByTip(rows: MailThreadSummary[]): MailThreadSummary[] {
  const sorted = [...rows].sort(newestFirst);
  const indexByKey = new Map<string, number>();
  const out: MailThreadSummary[] = [];
  for (const t of sorted) {
    const key = t.tipId || threadKey(t);
    const index = indexByKey.get(key);
    if (index == null) {
      indexByKey.set(key, out.length);
      out.push(t);
      continue;
    }
    const kept = out[index];
    const unread = kept.unread || t.unread;
    const hasCalendarInvite = kept.hasCalendarInvite || t.hasCalendarInvite;
    const hasAttachments = kept.hasAttachments || t.hasAttachments;
    const calendarInviteWhen = kept.calendarInviteWhen ?? t.calendarInviteWhen;
    // The folded copy is remembered on the row that stands for it, so an
    // action on the row can reach it — see `alsoIn` on the type.
    const copy = { account: t.account, threadId: t.threadId };
    const alsoIn =
      threadKey(copy) === threadKey(kept) ||
      kept.alsoIn?.some((c) => threadKey(c) === threadKey(copy))
        ? kept.alsoIn
        : [...(kept.alsoIn ?? []), copy, ...(t.alsoIn ?? [])];
    if (
      unread !== kept.unread ||
      hasCalendarInvite !== kept.hasCalendarInvite ||
      hasAttachments !== kept.hasAttachments ||
      calendarInviteWhen !== kept.calendarInviteWhen ||
      alsoIn !== kept.alsoIn
    ) {
      out[index] = {
        ...kept,
        unread,
        hasCalendarInvite,
        hasAttachments,
        calendarInviteWhen,
        alsoIn,
      };
    }
  }
  return foldLinked(out);
}

/** The rows made for a mailbox tab, so that a row is the same object on each render. */
const rowsInScope = new WeakMap<MailThreadSummary, Map<string, MailThreadSummary>>();

/**
 * The row as a tab of some mailboxes shows it, or null when no copy of the
 * conversation is in them.
 *
 * The list holds one row for a conversation, and that row is in one mailbox
 * (see dedupeThreadsByTip). A mail forwarded from one of our mailboxes to
 * another is in both, and the row is the receiving mailbox's. The tab of the
 * sending mailbox asked only for the row's own mailbox, so the conversation
 * was in that mailbox's inbox and not in its list.
 *
 * A copy in the tab stands for the conversation there: the row is the same,
 * in that copy's mailbox and thread, so a click opens the copy the reader is
 * looking for. The row's first mailbox goes into `alsoIn` with the others.
 */
export function rowInMailboxes(
  row: MailThreadSummary,
  passes: (account: string) => boolean
): MailThreadSummary | null {
  if (passes(row.account)) return row;
  const copy = row.alsoIn?.find((c) => passes(c.account));
  if (!copy) return null;
  const key = threadKey(copy);
  let made = rowsInScope.get(row);
  if (!made) rowsInScope.set(row, (made = new Map()));
  let shown = made.get(key);
  if (!shown) {
    shown = {
      ...row,
      account: copy.account,
      threadId: copy.threadId,
      alsoIn: [
        { account: row.account, threadId: row.threadId },
        ...(row.alsoIn ?? []).filter((c) => threadKey(c) !== key),
      ],
    };
    made.set(key, shown);
  }
  return shown;
}

/**
 * One row for a conversation that the reader continued from another mailbox.
 *
 * Mail to one address, answered from another: the answer and what follows
 * are in the second mailbox, and no message is in both, so the tips differ
 * and the two halves were two rows. The newer half's tip names the older
 * half's tip in its References. Then the older row is folded into the newer
 * one, as a copy is: it is remembered in `alsoIn`, so an action on the row
 * takes both halves, and the conversation view shows both
 * (lib/mail/local-thread.ts, `linksOf`).
 *
 * Only across mailboxes: inside one mailbox the server groups the mail, and
 * the list shows what it says. And only with the same subject, once "Re:"
 * and the like are off: an action takes the whole row, so a reply that
 * starts another topic must not bring the old conversation with it.
 *
 * `rows` are newest first, each tip once.
 */
function foldLinked(rows: MailThreadSummary[]): MailThreadSummary[] {
  if (!rows.some((t) => t.tipRefs?.length)) return rows;
  /**
   * The rows, by place in `out`, whose newest message names this id, newest
   * first. More than one row can name a message: two people answer one
   * letter, or someone answers it to start another topic. Each is tried in
   * turn. With only the newest kept, a reply under a new subject stood in
   * the way of the conversation that the older half belongs to.
   */
  const namedBy = new Map<string, number[]>();
  const out: MailThreadSummary[] = [];
  const mailboxes = (t: MailThreadSummary) => [t.account, ...(t.alsoIn ?? []).map((c) => c.account)].map((a) => a.toLowerCase());
  const note = (t: MailThreadSummary, index: number) => {
    for (const id of t.tipRefs ?? []) {
      const rows = namedBy.get(id);
      if (!rows) namedBy.set(id, [index]);
      else if (!rows.includes(index)) rows.push(index);
    }
  };
  for (const t of rows) {
    const candidates = t.tipId ? (namedBy.get(t.tipId) ?? []) : [];
    // Folded into one of those rows before: a list that is put together again
    // from rows already folded and the same rows fresh from a mailbox.
    if (candidates.some((index) => out[index].alsoIn?.some((c) => threadKey(c) === threadKey(t)))) continue;
    const index = candidates.find(
      (at) =>
        baseSubject(out[at].subject) === baseSubject(t.subject) &&
        !mailboxes(out[at]).some((mailbox) => mailboxes(t).includes(mailbox))
    );
    if (index == null) {
      note(t, out.length);
      out.push(t);
      continue;
    }
    const kept = out[index];
    out[index] = {
      ...kept,
      unread: kept.unread || t.unread,
      hasAttachments: kept.hasAttachments || t.hasAttachments,
      hasCalendarInvite: kept.hasCalendarInvite || t.hasCalendarInvite,
      calendarInviteWhen: kept.calendarInviteWhen ?? t.calendarInviteWhen,
      // Two halves with no message in both: the conversation is their sum.
      messageCount: kept.messageCount + t.messageCount,
      alsoIn: [...(kept.alsoIn ?? []), { account: t.account, threadId: t.threadId }, ...(t.alsoIn ?? [])],
    };
    // What the older half names may be a half older still.
    note(t, index);
  }
  return out;
}

/**
 * One bubble per message, however many copies of it the mailbox holds.
 *
 * Cc yourself and Exchange keeps two items: one in Sent Items, one in the
 * Inbox. They are the same message — one RFC 822 Message-ID, one thing the
 * reader wrote — but two ids, and the conversation is queried across the
 * whole mailbox, so both came back and the thread showed the message twice,
 * side by side, both drawn as outgoing because both are from the reader.
 *
 * Gmail never did this: it keeps one message and hangs both SENT and INBOX
 * on it. So the same account, cc'd to itself, read correctly on one provider
 * and doubled on the other — which is the part that made it a bug rather
 * than a choice. This is what makes the two agree.
 *
 * Order is kept, and the first copy of a message wins. Which one that is
 * does not show: the two are the same words from the same sender at the same
 * moment, and `own` is read off the From address, so they draw identically.
 *
 * A message with no Message-ID stands for itself. Some mailboxes have one,
 * and folding those together by a missing key would hide real messages.
 *
 * And one message that reached two of our mailboxes by two roads can come
 * with two Message-IDs: a server on one road (a forward from another of our
 * addresses) gave it a new one. Jo's one reply came in to KU's Exchange and
 * to the Gmail with two, and the thread showed it twice (Ulrik, 2026-12-03).
 * So a copy is also the same message when the sender, the moment (within
 * two minutes) and the start of the words are the same (`lookAlikeKey`),
 * and it is in another mailbox. Two in one mailbox are two messages: a
 * person who sends a letter again a minute later, corrected or with the file
 * this time, starts it with the same words, and the second was not shown.
 * They are one only if nothing in them differs.
 */
export function dedupeMessagesByRfcId<
  T extends {
    id: string;
    rfcMessageId?: string;
    fromEmail?: string;
    sentAt?: string | null;
    bodyText?: string;
    account?: string;
    attachments?: { filename: string; size?: number }[];
  },
>(messages: T[]): T[] {
  const seen = new Set<string>();
  /** Words-and-sender key → the messages kept with it, and where each one's copies are. */
  const lookAlikes = new Map<string, { at: number; whole: string; mailboxes: Set<string> }[]>();
  const out: T[] = [];
  for (const message of messages) {
    const rfcId = message.rfcMessageId?.trim().toLowerCase();
    if (rfcId) {
      if (seen.has(rfcId)) continue;
    }
    const key = lookAlikeKey(message);
    const at = message.sentAt ? Date.parse(message.sentAt) : NaN;
    if (key && !Number.isNaN(at)) {
      const kept = lookAlikes.get(key) ?? [];
      const mailbox = message.account?.trim().toLowerCase() ?? "";
      const whole = wholeOf(message);
      // One copy for each mailbox: a second there is another message.
      const same = kept.find(
        (k) => Math.abs(k.at - at) <= LOOK_ALIKE_MS && (k.whole === whole || !k.mailboxes.has(mailbox))
      );
      if (same) {
        same.mailboxes.add(mailbox);
        continue;
      }
      kept.push({ at, whole, mailboxes: new Set([mailbox]) });
      lookAlikes.set(key, kept);
    }
    if (rfcId) seen.add(rfcId);
    out.push(message);
  }
  return out;
}

/** How far apart two copies of one message can be dated: the two roads' clocks. */
const LOOK_ALIKE_MS = 2 * 60_000;
/** Shorter than this, the words say too little to call two messages one. */
const LOOK_ALIKE_MIN_CHARS = 20;

const plainWords = (text?: string) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** All that a message says and carries, to tell two in one mailbox apart. */
function wholeOf(message: { bodyText?: string; attachments?: { filename: string; size?: number }[] }): string {
  const files = (message.attachments ?? []).map((a) => `${a.filename}|${a.size ?? ""}`).sort();
  return [plainWords(message.bodyText), ...files].join("\n");
}

/**
 * The sender and the first words, spacing and case aside: what two copies
 * of one message share when their Message-IDs do not. Null when there are
 * too few words to go on (a body not loaded yet, or "Thanks!").
 */
function lookAlikeKey(message: { fromEmail?: string; bodyText?: string }): string | null {
  const from = message.fromEmail?.trim().toLowerCase();
  const words = plainWords(message.bodyText).slice(0, 200);
  if (!from || words.length < LOOK_ALIKE_MIN_CHARS) return null;
  return `${from}\n${words}`;
}

/**
 * Whether this row is the one that stands for that conversation.
 *
 * Not the same question as key equality. A conversation cc'd into two of
 * our mailboxes is one row, and which copy wins the row is decided by a
 * sort whose ties fall to fetch order — so the row's own key can change
 * between two polls while the row looks exactly the same. Anything that
 * matches the open thread against the list by key alone — the highlight,
 * the arrow keys, the copies an action gathers — quietly loses the row
 * when that happens. Each of those losses is a way to act on a
 * conversation that the reader never chose. The row stands for its own
 * key and for every copy folded into it, and this is the question to ask.
 */
export function rowStandsFor(
  row: MailThreadSummary,
  ref: ThreadRef
): boolean {
  const key = threadKey(ref);
  if (threadKey(row) === key) return true;
  return row.alsoIn?.some((c) => threadKey(c) === key) ?? false;
}

/**
 * The row and every copy behind it: what an action on the row acts on.
 *
 * `t` may be a bare {account, threadId} — the open thread, say — so the
 * copies are read off the row in the list that stands for it. Found by
 * what the row stands for, not by its key: when the row is standing on
 * its other copy, the action must still take both, or the row survives
 * its own deletion and invites a second press that lands on a
 * conversation the reader never meant to touch. Deduplicated, and the
 * asked-for copy first.
 */
export function everyCopy(
  t: { account: string; threadId: string },
  rows: MailThreadSummary[]
): { account: string; threadId: string }[] {
  const key = threadKey(t);
  const row = rows.find((x) => rowStandsFor(x, t));
  const out: { account: string; threadId: string }[] = [
    { account: t.account, threadId: t.threadId },
  ];
  const seen = new Set([key]);
  const copies = row
    ? [{ account: row.account, threadId: row.threadId }, ...(row.alsoIn ?? [])]
    : [];
  for (const c of copies) {
    const k = threadKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ account: c.account, threadId: c.threadId });
  }
  return out;
}

/**
 * `everyCopy`, for several rows at once: what an action on a selection, or on
 * a person's whole pile, acts on. No copy is named twice, however the rows
 * overlap, so nothing is asked of a provider twice.
 *
 * "Delete forever" needs this more than any other action. It took only the
 * row's own copy at first. In Trash, a mail that had arrived in two mailboxes
 * was then deleted from one of them, and the other copy took the row's place:
 * the same subject in the same spot, above a dialog that had just said the
 * conversation was gone everywhere.
 */
export function everyCopyOfEach(
  asked: { account: string; threadId: string }[],
  rows: MailThreadSummary[]
): { account: string; threadId: string }[] {
  const seen = new Set<string>();
  const out: { account: string; threadId: string }[] = [];
  for (const t of asked) {
    for (const copy of everyCopy(t, rows)) {
      const key = threadKey(copy);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(copy);
    }
  }
  return out;
}

/**
 * The list after a failed or undone action: the rows it changed or took
 * out, back as they were, and nothing else changed.
 *
 * It does not put back the whole list as it was when the action began. If
 * it did, and the reader archives a few quickly, one that fails brings back
 * every row archived after it, too. `keys` are the rows
 * the action was on, by their own key or a copy folded into them.
 */
export function withRowsBack(
  current: MailThreadSummary[],
  before: MailThreadSummary[],
  keys: readonly string[]
): MailThreadSummary[] {
  const wanted = new Set(keys);
  const named = (t: MailThreadSummary) =>
    wanted.has(threadKey(t)) || (t.alsoIn?.some((c) => wanted.has(threadKey(c))) ?? false);
  const old = before.filter(named);
  if (!old.length) return current;
  const oldKeys = new Set(old.map(threadKey));
  const kept = current.filter((t) => !oldKeys.has(threadKey(t)));
  return [...kept, ...old].sort(newestFirst);
}
