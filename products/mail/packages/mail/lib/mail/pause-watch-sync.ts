/**
 * Pure rules for surfacing replies to watched threads while their mailbox
 * is paused.
 *
 * Sibling of `snooze-wake-paused.ts`: while a mailbox is paused, the inbox
 * list is not read whole, so other new mail stays held back. Only threads
 * explicitly marked "Let replies through while paused" (`pause-watch.ts`)
 * are checked individually and merged back into the inbox list.
 *
 * No React here so unit tests can exercise every branch directly.
 */

import { mailboxAddresses } from "@/lib/mail/exchange-own-addresses";
import {
  normalizeWatchSubject,
  type PausedThreadWatch,
} from "@/lib/mail/pause-watch";
import { detailWithoutHeldBack } from "@/lib/mail/local-thread";
import { threadKey } from "@/lib/mail/thread-copies";
import type { MailThreadDetail, MailThreadSummary } from "@/lib/mail/types";
import { normalizeEmail } from "@/lib/own-addresses";

/** How often watched threads are re-checked while a mailbox is paused. */
export const WATCHED_POLL_MS = 30_000;

type DetailListener = (detail: MailThreadDetail) => void;
const detailListeners = new Set<DetailListener>();

/** Tell the paused list about a freshly loaded watched conversation so its row updates at once. */
export function notifyWatchedThreadDetail(detail: MailThreadDetail): void {
  for (const fn of detailListeners) fn(detail);
}

export function subscribeWatchedThreadDetail(fn: DetailListener): () => void {
  detailListeners.add(fn);
  return () => {
    detailListeners.delete(fn);
  };
}

function firstLineSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function normalizeRfcId(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

/**
 * True when the message came from this mailbox — either its connected address
 * or one of its known aliases (for example an Exchange send-as address) —
 * matching with Gmail dot/+tag normalization.
 */
function isFromThisMailbox(
  m: { fromEmail?: string },
  mailboxAccount: string
): boolean {
  const sender = normalizeEmail(m.fromEmail ?? "");
  if (!sender || !mailboxAccount.trim()) return false;
  return mailboxAddresses(mailboxAccount).some(
    (addr) => normalizeEmail(addr) === sender
  );
}

function externalParticipantsOf(
  detail: MailThreadDetail
): { name: string; email: string }[] {
  const seen = new Set<string>();
  const out: { name: string; email: string }[] = [];
  for (const m of detail.messages) {
    if (isFromThisMailbox(m, detail.account)) continue;
    const email = m.fromEmail.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push({ name: m.fromName || email, email });
  }
  return out;
}

/**
 * Whether a fetched watched thread has a newer reply to surface in the
 * paused inbox list.
 *
 * - If the row is already in the inbox list: true when the thread has more
 *   messages or a newer timestamp than the row currently shown.
 * - If the row is not in the inbox list (e.g., it was archived or newly sent
 *   from Compose): true only when someone else replied after the pause
 *   cut-off (or after the watch started), so an unanswered Sent mail does
 *   not jump into Inbox prematurely.
 */
export function hasNewerWatchedActivity(
  detail: MailThreadDetail,
  existing: MailThreadSummary | undefined,
  watch: PausedThreadWatch,
  cutOff: number | null
): boolean {
  const last = detail.messages[detail.messages.length - 1];
  if (!last) return false;
  const lastAtMs = last.sentAt ? Date.parse(last.sentAt) : NaN;
  const count = Math.max(detail.totalMessageCount ?? detail.messages.length, detail.messages.length);
  if (existing) {
    const existingAtMs = existing.lastAt ? Date.parse(existing.lastAt) : NaN;
    if (count > existing.messageCount) return true;
    if (Number.isFinite(lastAtMs) && Number.isFinite(existingAtMs) && lastAtMs > existingAtMs + 1000) {
      return true;
    }
    return false;
  }
  // Not in Inbox yet: if archived, surface only when a reply arrives after the archive.
  if (watch.archivedAt != null) {
    return detail.messages.some((m) => {
      if (isFromThisMailbox(m, detail.account)) return false;
      const at = m.sentAt ? Date.parse(m.sentAt) : NaN;
      return Number.isFinite(at) && at > watch.archivedAt!;
    });
  }
  // Never archived (e.g. newly sent from Compose): surface once a reply from
  // another address arrives after the pause began or after the watch started.
  const since = Math.min(watch.addedAt, cutOff ?? watch.addedAt) - 60_000;
  return detail.messages.some((m) => {
    if (isFromThisMailbox(m, detail.account)) return false;
    const at = m.sentAt ? Date.parse(m.sentAt) : NaN;
    return Number.isFinite(at) && at >= since;
  });
}

/** Build a list row summary from a watched thread's fresh detail. */
export function summaryFromWatchedDetail(
  detail: MailThreadDetail,
  existing?: MailThreadSummary
): MailThreadSummary | null {
  const last = detail.messages[detail.messages.length - 1];
  if (!last) return null;
  const lastAt = last.sentAt || existing?.lastAt || new Date().toISOString();
  const count = Math.max(detail.totalMessageCount ?? detail.messages.length, detail.messages.length);
  const externals = externalParticipantsOf(detail);
  const newestExternal = [...detail.messages]
    .reverse()
    .find((m) => !isFromThisMailbox(m, detail.account));
  const fromName =
    newestExternal?.fromName ||
    existing?.fromName ||
    last.fromName ||
    last.fromEmail;
  const fromEmail =
    newestExternal?.fromEmail ||
    existing?.fromEmail ||
    last.fromEmail;
  const hasReadFlags = detail.messages.some((m) => typeof m.unread === "boolean");
  const unread = hasReadFlags
    ? detail.messages.some((m) => m.unread === true)
    : Boolean(existing?.unread);
  const snippet = firstLineSnippet(last.bodyText) || existing?.snippet || "";
  const hasAttachments = detail.messages.some((m) => (m.attachments?.length ?? 0) > 0);
  const fromMe = detail.messages.some((m) => isFromThisMailbox(m, detail.account));
  const subject =
    (last.subject?.trim() || detail.subject || existing?.subject || "").trim();
  return {
    ...(existing ?? null),
    account: detail.account,
    threadId: detail.threadId,
    subject,
    fromName,
    fromEmail,
    snippet,
    lastAt,
    unread,
    messageCount: count,
    tab: existing?.tab ?? "people",
    externalParticipants: externals.length ? externals : (existing?.externalParticipants ?? []),
    fromMe,
    ...(hasAttachments ? { hasAttachments: true } : null),
    ...(last.rfcMessageId ? { tipId: last.rfcMessageId.trim().toLowerCase() } : null),
  };
}

function sameWatchedRow(a: MailThreadSummary, b: MailThreadSummary): boolean {
  return (
    a.lastAt === b.lastAt &&
    a.messageCount === b.messageCount &&
    a.snippet === b.snippet &&
    a.unread === b.unread &&
    Boolean(a.hasAttachments) === Boolean(b.hasAttachments) &&
    a.subject === b.subject
  );
}

/**
 * Merge updated or newly surfaced watched rows into the inbox list,
 * replacing existing rows in place and sorting updated rows by `lastAt`.
 * Returns `list` unchanged when nothing differed.
 */
export function withWatchedRows(
  list: readonly MailThreadSummary[],
  updates: readonly MailThreadSummary[]
): MailThreadSummary[] {
  if (!updates.length) return list as MailThreadSummary[];
  const byKey = new Map(list.map((row) => [threadKey(row), row] as const));
  const changed: MailThreadSummary[] = [];
  for (const row of updates) {
    const prev = byKey.get(threadKey(row));
    if (!prev || !sameWatchedRow(prev, row)) changed.push(row);
  }
  if (!changed.length) return list as MailThreadSummary[];
  const drop = new Set(changed.map(threadKey));
  const next = list.filter((row) => !drop.has(threadKey(row)));
  for (const row of changed) {
    const at = Date.parse(row.lastAt);
    const index = next.findIndex((t) => Date.parse(t.lastAt) < at);
    if (index < 0) next.push(row);
    else next.splice(index, 0, row);
  }
  return next;
}

/**
 * Rebuild a paused list row from only the messages under the cut-off after its
 * watch stops, or return null when the row must leave the list.
 */
export function rollbackWatchedRow(
  detail: MailThreadDetail | null,
  existing: MailThreadSummary,
  wasInsertedByWatch: boolean
): MailThreadSummary | null {
  if (wasInsertedByWatch || !detail) return null;
  const trimmed = detailWithoutHeldBack(detail).detail;
  if (!trimmed.messages.length) return null;
  const rebuilt = summaryFromWatchedDetail(trimmed, {
    ...existing,
    subject: trimmed.subject,
    snippet: "",
    unread: false,
  });
  return rebuilt;
}

/** Apply row replacements and removals to a list (re-sorting by date in Inbox, keeping order in Search). */
export function applyWatchedRowChanges(
  list: readonly MailThreadSummary[],
  updates: readonly MailThreadSummary[],
  removals: ReadonlySet<string>,
  inboxShown: boolean
): MailThreadSummary[] {
  if (!updates.length && !removals.size) return list as MailThreadSummary[];
  let next: MailThreadSummary[] = list as MailThreadSummary[];
  if (removals.size) {
    const filtered = next.filter((row) => !removals.has(threadKey(row)));
    if (filtered.length !== next.length) next = filtered;
  }
  if (!updates.length) return next;
  if (!inboxShown) {
    const byKey = new Map(updates.map((u) => [threadKey(u), u] as const));
    let changed = false;
    const mapped = next.map((row) => {
      const hit = byKey.get(threadKey(row));
      if (!hit || sameWatchedRow(row, hit)) return row;
      changed = true;
      return hit;
    });
    return changed ? mapped : next;
  }
  return withWatchedRows(next, updates);
}

/** Maximum time skew allowed when matching a pending watch by subject + recipients. */
const PENDING_FALLBACK_BEFORE_MS = 60_000;
const PENDING_FALLBACK_AFTER_MS = 180_000;

/**
 * Match a pending watch (from a newly sent Exchange/Outlook/SMTP mail whose
 * server threadId was unknown at send time) against a candidate thread.
 */
export function matchPendingWatch(
  watch: PausedThreadWatch,
  candidate: {
    subject: string;
    lastAt: string;
    messages?: {
      rfcMessageId?: string | null;
      references?: string | null;
      toEmails?: string[];
      fromEmail?: string;
      sentAt?: string | null;
    }[];
  }
): boolean {
  const targetRfc = normalizeRfcId(watch.rfcMessageId);
  if (targetRfc && candidate.messages?.length) {
    for (const m of candidate.messages) {
      if (normalizeRfcId(m.rfcMessageId) === targetRfc) return true;
      if (m.references && m.references.toLowerCase().includes(targetRfc)) return true;
    }
  }
  if (!watch.subject || !watch.to?.length || !candidate.messages?.length) return false;
  if (normalizeWatchSubject(candidate.subject) !== watch.subject) return false;
  const minAt = watch.addedAt - PENDING_FALLBACK_BEFORE_MS;
  const maxAt = watch.addedAt + PENDING_FALLBACK_AFTER_MS;
  const inWindow = (iso: string | null | undefined) => {
    const at = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(at) && at >= minAt && at <= maxAt;
  };
  const targets = new Set(watch.to);
  const bareEmail = (raw: string) => {
    const m = raw.match(/<([^>]+)>/);
    return (m ? m[1] : raw).trim().toLowerCase();
  };
  return candidate.messages.some((m) => {
    const msgTimeOk = m.sentAt ? inWindow(m.sentAt) : inWindow(candidate.lastAt);
    if (!msgTimeOk) return false;
    if (m.fromEmail && targets.has(bareEmail(m.fromEmail))) return true;
    return (m.toEmails ?? []).some((e) => targets.has(bareEmail(e)));
  });
}
