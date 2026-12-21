"use client";

/**
 * Puts snoozed threads back into a paused inbox when their time comes.
 *
 * The rules, and why a snooze is stronger than a pause, are in
 * lib/mail/snooze-wake-paused. This reads the paused mailboxes' snoozes from
 * the local copy, waits for the next one to wake, and adds the woken rows to
 * the list on screen. Nothing new is fetched: the list itself is not read
 * again until the pause ends.
 */

import * as React from "react";

import { patchCachedThreads } from "@/components/mail/mail-list-state";
import { MAIL_THREADS_GONE_EVENT } from "@/components/mail/use-thread-removal";
import { mailApiJson } from "@/lib/mail/api";
import { summaryIsHidden, type HiddenRows } from "@/lib/mail/hidden-rows";
import { mailPauseVerdictForAccount, type MailPauseState } from "@/lib/mail/quiet-hours";
import {
  nextWakeWhilePaused,
  PAUSED_SNOOZE_REREAD_MS,
  wakeLookbackFrom,
  wokenWhilePaused,
  withWokenRows,
} from "@/lib/mail/snooze-wake-paused";
import { threadKey } from "@/lib/mail/thread-copies";
import { isAccountPausedNow, readLastLiveReads, writeLiveReads } from "@/lib/mail/pause-cut-off";
import type { MailThreadSummary } from "@/lib/mail/types";

/**
 * These mailboxes' inboxes were just read from the provider, not paused.
 *
 * `upTo` is how far each read reached (the list's answer says it): the
 * copy's newest mail, or the time the read began. Without it, the time now.
 * The time now was not right for a copy that was behind: mail that came
 * before that time, and was stored after it, was not in the list, but it
 * passed the cut-off of the pause that followed.
 */
export function noteLiveRead(emails: readonly string[], upTo?: Readonly<Record<string, number>> | null): void {
  if (!emails.length) return;
  const now = Date.now();
  const atNow = new Date(now);
  const reads: Record<string, number> = {};
  for (const email of emails) {
    // Never advance a paused mailbox's cut-off (e.g. from an in-flight read
    // that started before the pause or a mount-time read before state settled).
    if (isAccountPausedNow(email, atNow)) continue;
    const at = upTo?.[email] ?? upTo?.[email.toLowerCase()];
    reads[email] = typeof at === "number" && Number.isFinite(at) ? Math.min(at, now) : now;
  }
  if (Object.keys(reads).length) writeLiveReads(reads);
}

/** The list is the inbox: not a folder, not a search. */
export function showsInbox(
  search: string,
  activeFolder: { role?: string } | null,
  folder: string
): boolean {
  if (search) return false;
  return activeFolder ? activeFolder.role === "inbox" : folder === "inbox";
}

/** A list read landed: the one mailbox it asked, or all that are live. */
export function noteListRead(read: {
  inbox: boolean;
  snoozedView: boolean;
  account: string | null;
  emails: readonly string[];
  upTo?: Readonly<Record<string, number>> | null;
}): void {
  if (!read.inbox || read.snoozedView) return;
  noteLiveRead(read.account ? [read.account] : read.emails, read.upTo);
}

/**
 * The earliest last live read of these mailboxes. The list on screen was read
 * then, so a snooze that woke after it is not in it. Null when never noted.
 */
function lastLiveRead(emails: readonly string[]): number | null {
  const reads = readLastLiveReads();
  const times = emails.map((e) => reads[e.toLowerCase()]).filter((t): t is number => typeof t === "number");
  return times.length ? Math.min(...times) : null;
}

export function usePausedSnoozeWakes({
  inboxShown,
  listEmails,
  pauseState,
  setThreads,
  viewerId,
  listCacheKey,
  hiddenRowsRef,
  listViewIdRef,
}: {
  /** The inbox is the list on screen: not a folder, not a search. */
  inboxShown: boolean;
  listEmails: string[];
  pauseState: MailPauseState;
  setThreads: React.Dispatch<React.SetStateAction<MailThreadSummary[]>>;
  viewerId: string;
  listCacheKey: string;
  hiddenRowsRef?: React.RefObject<HiddenRows>;
  listViewIdRef?: React.RefObject<string>;
}) {
  const emailsKey = listEmails.join("|");
  /**
   * Thread keys removed by the reader, mapped to when they left.
   *
   * A snooze that had already woken before the thread was deleted or archived
   * must never be put back into a paused inbox by a later reread. A new
   * snooze set after that moment wakes at a later time (`wakeAt > dismissedAt`)
   * and still comes back on time.
   */
  const dismissedRef = React.useRef<Map<string, number>>(new Map());

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const onGone = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!Array.isArray(detail)) return;
      const now = Date.now();
      for (const key of detail) {
        if (typeof key === "string" && key) dismissedRef.current.set(key, now);
      }
    };
    window.addEventListener(MAIL_THREADS_GONE_EVENT, onGone);
    return () => window.removeEventListener(MAIL_THREADS_GONE_EVENT, onGone);
  }, []);

  React.useEffect(() => {
    if (!inboxShown) return;
    const paused = () =>
      listEmails.filter((email) => mailPauseVerdictForAccount(pauseState, email, new Date()).paused);
    if (!paused().length) return;

    let live = true;
    let timer = 0;
    let snoozed: MailThreadSummary[] = [];

    const rowAllowed = (row: MailThreadSummary, now: number): boolean => {
      if (hiddenRowsRef?.current && listViewIdRef?.current) {
        if (summaryIsHidden(hiddenRowsRef.current, row, listViewIdRef.current, now)) return false;
      }
      const dismissedAt = dismissedRef.current.get(threadKey(row));
      if (dismissedAt != null && row.snoozedUntil) {
        const wakeAt = Date.parse(row.snoozedUntil);
        if (Number.isFinite(wakeAt) && wakeAt <= dismissedAt) return false;
      }
      return true;
    };

    const wake = () => {
      const now = Date.now();
      const eligible = snoozed.filter((row) => rowAllowed(row, now));
      const woken = wokenWhilePaused(eligible, paused(), now);
      if (!woken.length) return;
      const keys = new Set(woken.map(threadKey));
      snoozed = snoozed.filter((row) => !keys.has(threadKey(row)));
      setThreads((current) => {
        const next = withWokenRows(current, woken);
        if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
        return next;
      });
    };

    const schedule = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      const next = nextWakeWhilePaused(snoozed, paused(), now);
      const wait = Math.min(PAUSED_SNOOZE_REREAD_MS, next === null ? Infinity : Math.max(0, next - now));
      timer = window.setTimeout(() => void tick(), wait);
    };

    const tick = async () => {
      if (!live) return;
      // A pause that has ended hands the list back to its own reads.
      if (!paused().length) return;
      wake();
      try {
        // Back to the last live read: a snooze that woke since then, while
        // the app was closed, is missing from the list on screen too. Never
        // further: one that woke before it was in that list, and the reader
        // may have archived it since.
        const since = wakeLookbackFrom(lastLiveRead(paused()), Date.now());
        const params = new URLSearchParams();
        params.set("since", new Date(since).toISOString());
        const answer = await mailApiJson<{ threads?: MailThreadSummary[] }>(`/api/mail/snoozed?${params.toString()}`);
        if (!live) return;
        snoozed = Array.isArray(answer?.threads) ? answer.threads : [];
      } catch {
        /* the rows from the last read stand in */
      }
      if (!live) return;
      wake();
      schedule();
    };

    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // listEmails is read through its key: a new array of the same mailboxes
    // is not a change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxShown, emailsKey, pauseState, setThreads, viewerId, listCacheKey]);
}
