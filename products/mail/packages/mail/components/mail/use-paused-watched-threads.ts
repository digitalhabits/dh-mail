"use client";

/**
 * Polls only the conversations marked "Let replies come through while paused"
 * so replies to those conversations land in a paused inbox without loading any
 * other paused mail. When a watch stops or expires while paused, rolls the row
 * back to its pre-cut-off state (or removes watch-only rows) in both state and
 * list cache.
 */

import * as React from "react";

import { patchCachedThreads } from "@/components/mail/mail-list-state";
import { usePausedSnoozeWakes } from "@/components/mail/use-paused-snooze-wakes";
import { usePausedPersonWatches, usePausedWatches } from "@/components/mail/use-paused-watches";
import { mailApiJson } from "@/lib/mail/api";
import { rowIsHidden, type HiddenRows } from "@/lib/mail/hidden-rows";
import { pauseCutOff } from "@/lib/mail/pause-cut-off";
import {
  findMatchingPersonWatchForDetail,
  findMatchingPersonWatchForSummary,
  isThreadSummaryWatchedByPerson,
  isThreadWatchedWhilePaused,
  listPausedPersonWatches,
  listPausedWatches,
  matchesPersonWatchParticipants,
  pendingWatchesFor,
  personWatchSearchQuery,
  resolvePendingWatch,
  type PausedPersonWatch,
  type PausedThreadWatch,
} from "@/lib/mail/pause-watch";
import { threadPeople } from "@/lib/mail/person-participants";
import { isOwnPersonalAddress, normalizeEmail } from "@/lib/own-addresses";
import {
  applyWatchedRowChanges,
  hasNewerWatchedActivity,
  matchPendingWatch,
  rollbackWatchedRow,
  subscribeWatchedThreadDetail,
  summaryFromWatchedDetail,
  WATCHED_POLL_MS,
} from "@/lib/mail/pause-watch-sync";
import { mailPauseVerdictForAccount, type MailPauseState } from "@/lib/mail/quiet-hours";
import { threadKey } from "@/lib/mail/thread-copies";
import type { MailThreadDetail, MailThreadSummary } from "@/lib/mail/types";

function isNewerPersonWatchRow(
  row: MailThreadSummary,
  existing: MailThreadSummary | undefined,
  cutOff: number | null,
  watchAddedAt: number
): boolean {
  const rowAtMs = row.lastAt ? Date.parse(row.lastAt) : NaN;
  if (existing) {
    const existingAtMs = existing.lastAt ? Date.parse(existing.lastAt) : NaN;
    return (
      row.messageCount > existing.messageCount ||
      (Number.isFinite(rowAtMs) && Number.isFinite(existingAtMs) && rowAtMs > existingAtMs + 1000)
    );
  }
  const since = (cutOff ?? watchAddedAt) - 1000;
  return Number.isFinite(rowAtMs) && rowAtMs >= since;
}

async function pollPersonWatch(input: {
  account: string;
  pw: PausedPersonWatch;
  cutOff: number | null;
  currentByKey: ReadonlyMap<string, MailThreadSummary>;
  handledKeys: Set<string>;
  insertedByWatch: Set<string>;
  touchedByPersonWatch: Set<string>;
  updates: MailThreadSummary[];
  refreshedKeys: { account: string; threadId: string }[];
  isLive: () => boolean;
  isRowHidden: (account: string, threadId: string) => boolean;
}): Promise<void> {
  const { account, pw, cutOff, currentByKey, handledKeys, insertedByWatch, touchedByPersonWatch, updates, refreshedKeys, isLive, isRowHidden } = input;
  const q = personWatchSearchQuery(pw);
  if (!q) return;
  const params = new URLSearchParams({
    account,
    folder: "inbox",
    folderScoped: "1",
    q,
    watchBypass: "1",
    fresh: "1",
  });
  const res = await mailApiJson<{ threads?: MailThreadSummary[] }>(
    `/api/mail/threads?${params.toString()}`
  ).catch(() => null);
  if (!isLive()) return;
  const rows = Array.isArray(res?.threads) ? res.threads : [];
  for (const row of rows) {
    if (row.account.toLowerCase() !== account.toLowerCase()) continue;
    if (isRowHidden(row.account, row.threadId)) continue;
    if (!findMatchingPersonWatchForSummary(row)) continue;
    const key = threadKey(row);
    if (handledKeys.has(key)) continue;
    const existing = currentByKey.get(key);
    if (!isNewerPersonWatchRow(row, existing, cutOff, pw.addedAt)) continue;
    if (!existing) insertedByWatch.add(key);
    touchedByPersonWatch.add(key);
    handledKeys.add(key);
    updates.push(row);
    refreshedKeys.push({ account: row.account, threadId: row.threadId });
  }
}

async function pollAllPersonWatches(input: {
  paused: readonly string[];
  activePeople: readonly PausedPersonWatch[];
  currentByKey: ReadonlyMap<string, MailThreadSummary>;
  handledKeys: Set<string>;
  insertedByWatch: Set<string>;
  touchedByPersonWatch: Set<string>;
  updates: MailThreadSummary[];
  refreshedKeys: { account: string; threadId: string }[];
  isLive: () => boolean;
  isRowHidden: (account: string, threadId: string) => boolean;
}): Promise<void> {
  for (const account of input.paused) {
    if (!input.isLive()) break;
    const cutOff = pauseCutOff(account);
    for (const pw of input.activePeople) {
      if (!input.isLive()) break;
      await pollPersonWatch({ ...input, account, pw, cutOff });
    }
  }
}

export function usePausedWatchedThreads({
  inboxShown,
  listEmails,
  pauseState,
  threadsRef,
  setThreads,
  viewerId,
  listCacheKey,
  onWatchedThreadUpdated,
  hiddenRowsRef,
  listViewIdRef,
}: {
  /** The inbox is the list on screen: not a folder, not a search. */
  inboxShown: boolean;
  listEmails: string[];
  pauseState: MailPauseState;
  threadsRef: React.MutableRefObject<MailThreadSummary[]>;
  setThreads: React.Dispatch<React.SetStateAction<MailThreadSummary[]>>;
  viewerId: string;
  listCacheKey: string;
  onWatchedThreadUpdated?: (account: string, threadId: string) => void;
  hiddenRowsRef?: React.RefObject<HiddenRows>;
  listViewIdRef?: React.RefObject<string>;
}) {
  const watches = usePausedWatches();
  const personWatches = usePausedPersonWatches();
  const emailsKey = listEmails.join("|");
  const watchesKey = watches.map((w) => `${w.id}:${w.account}:${w.threadId ?? ""}`).join("|");
  const personWatchesKey = personWatches.map((w) => `${w.id}:${w.key}:${w.emails.join(",")}`).join("|");
  const onUpdatedRef = React.useRef(onWatchedThreadUpdated);
  React.useInsertionEffect(() => {
    onUpdatedRef.current = onWatchedThreadUpdated;
  });

  const isRowHidden = React.useCallback(
    (account: string, threadId: string) =>
      Boolean(
        hiddenRowsRef?.current &&
          listViewIdRef?.current &&
          rowIsHidden(
            hiddenRowsRef.current,
            threadKey({ account, threadId }),
            listViewIdRef.current,
            Date.now()
          )
      ),
    [hiddenRowsRef, listViewIdRef]
  );

  /** Resolved watches seen on the prior render, to detect Stop or expiry. */
  const prevWatchedRef = React.useRef<Map<string, { account: string; threadId: string; wasArchived: boolean }>>(
    new Map()
  );
  /** Person/group watches seen on the prior render, to detect Stop or expiry. */
  const prevPersonWatchesRef = React.useRef<Map<string, PausedPersonWatch>>(new Map());
  /** Rows inserted into Inbox only because of a watch (absent before watch). */
  const insertedByWatchRef = React.useRef<Set<string>>(new Set());
  /** Rows updated or inserted via a person/group watch, for rollback on Stop. */
  const touchedByPersonWatchRef = React.useRef<Set<string>>(new Set());

  // Roll back or drop rows whose watch just stopped or expired while paused.
  React.useEffect(() => {
    const currentMap = new Map<string, { account: string; threadId: string; wasArchived: boolean }>();
    for (const w of watches) {
      if (!w.threadId) continue;
      const key = threadKey({ account: w.account, threadId: w.threadId });
      currentMap.set(key, {
        account: w.account,
        threadId: w.threadId,
        wasArchived: typeof w.archivedAt === "number",
      });
    }
    const stopped: { key: string; account: string; threadId: string; wasArchived: boolean }[] = [];
    for (const [key, entry] of prevWatchedRef.current) {
      if (!currentMap.has(key)) stopped.push({ key, ...entry });
    }
    prevWatchedRef.current = currentMap;
    if (!stopped.length) return;

    const pausedSet = new Set(
      listEmails
        .filter((email) => mailPauseVerdictForAccount(pauseState, email, new Date()).paused)
        .map((e) => e.toLowerCase())
    );
    const relevant = stopped.filter((s) => pausedSet.has(s.account.toLowerCase()));
    if (!relevant.length) return;

    let live = true;
    void (async () => {
      const currentByKey = new Map(threadsRef.current.map((row) => [threadKey(row), row] as const));
      const updates: MailThreadSummary[] = [];
      const removals = new Set<string>();

      for (const item of relevant) {
        if (!live) return;
        const existing = currentByKey.get(item.key);
        // Keep the row untouched if an active person/group watch still covers it.
        if (existing && isThreadSummaryWatchedByPerson(existing)) continue;
        const wasInserted = insertedByWatchRef.current.has(item.key) || item.wasArchived;
        insertedByWatchRef.current.delete(item.key);
        if (!existing) {
          if (wasInserted) removals.add(item.key);
          continue;
        }
        if (wasInserted && inboxShown) {
          removals.add(item.key);
          continue;
        }
        const params = new URLSearchParams({
          account: item.account,
          id: item.threadId,
          markRead: "0",
        });
        const res = await mailApiJson<{ thread?: MailThreadDetail }>(
          `/api/mail/thread?${params.toString()}`
        ).catch(() => null);
        if (!live) return;
        const rebuilt = rollbackWatchedRow(res?.thread ?? null, existing, false);
        if (!rebuilt) removals.add(item.key);
        else updates.push(rebuilt);
      }

      if (!live || (!updates.length && !removals.size)) return;
      setThreads((current) => {
        // Rollback only updates rows still on screen; it must never put a
        // deleted or archived row back into the paused inbox.
        const present = new Set(current.map(threadKey));
        const liveUpdates = updates.filter(
          (u) => present.has(threadKey(u)) && !isRowHidden(u.account, u.threadId)
        );
        if (!liveUpdates.length && !removals.size) return current;
        const next = applyWatchedRowChanges(current, liveUpdates, removals, inboxShown);
        if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
        return next;
      });
    })();

    return () => {
      live = false;
    };
    // listEmails and watches are tracked through their stable keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchesKey, emailsKey, inboxShown, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);

  // Roll back or drop rows when a person or group watch stops or expires while paused.
  React.useEffect(() => {
    const currentMap = new Map<string, PausedPersonWatch>();
    for (const w of personWatches) currentMap.set(w.key, w);
    const stopped: PausedPersonWatch[] = [];
    for (const [key, entry] of prevPersonWatchesRef.current) {
      if (!currentMap.has(key)) stopped.push(entry);
    }
    prevPersonWatchesRef.current = currentMap;
    if (!stopped.length) return;

    const pausedSet = new Set(
      listEmails
        .filter((email) => mailPauseVerdictForAccount(pauseState, email, new Date()).paused)
        .map((e) => e.toLowerCase())
    );
    if (!pausedSet.size) return;

    const matchesStopped = (row: MailThreadSummary) => {
      const { externals } = threadPeople(row);
      const extEmails = externals.map((p) => p.email);
      const from = normalizeEmail(row.fromEmail);
      const latestExternalFrom =
        from && from !== normalizeEmail(row.account) && !isOwnPersonalAddress(from) ? from : undefined;
      return stopped.some((w) =>
        matchesPersonWatchParticipants(w, { externals: extEmails, latestExternalFrom })
      );
    };

    const candidates = threadsRef.current.filter((row) => {
      if (!pausedSet.has(row.account.toLowerCase())) return false;
      if (isThreadWatchedWhilePaused(row.account, row.threadId)) return false;
      if (isThreadSummaryWatchedByPerson(row)) return false;
      const key = threadKey(row);
      return touchedByPersonWatchRef.current.has(key) || matchesStopped(row);
    });
    if (!candidates.length) return;

    let live = true;
    void (async () => {
      const updates: MailThreadSummary[] = [];
      const removals = new Set<string>();
      for (const existing of candidates) {
        if (!live) return;
        const key = threadKey(existing);
        const wasInserted = insertedByWatchRef.current.has(key);
        insertedByWatchRef.current.delete(key);
        touchedByPersonWatchRef.current.delete(key);
        if (wasInserted && inboxShown) {
          removals.add(key);
          continue;
        }
        const cutOff = pauseCutOff(existing.account);
        const lastAtMs = existing.lastAt ? Date.parse(existing.lastAt) : NaN;
        if (cutOff == null || !Number.isFinite(lastAtMs) || lastAtMs < cutOff) continue;
        const params = new URLSearchParams({
          account: existing.account,
          id: existing.threadId,
          markRead: "0",
        });
        const res = await mailApiJson<{ thread?: MailThreadDetail }>(
          `/api/mail/thread?${params.toString()}`
        ).catch(() => null);
        if (!live) return;
        const rebuilt = rollbackWatchedRow(res?.thread ?? null, existing, false);
        if (!rebuilt) removals.add(key);
        else updates.push(rebuilt);
      }
      if (!live || (!updates.length && !removals.size)) return;
      setThreads((current) => {
        const next = applyWatchedRowChanges(current, updates, removals, inboxShown);
        if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
        return next;
      });
    })();

    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personWatchesKey, emailsKey, inboxShown, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);

  // Apply fresh watched details pushed by an open ThreadPane in the same step.
  React.useEffect(() => {
    if (!watches.length && !personWatches.length) return;
    return subscribeWatchedThreadDetail((detail) => {
      const threadWatch = isThreadWatchedWhilePaused(detail.account, detail.threadId)
        ? listPausedWatches().find(
            (w) => w.threadId === detail.threadId && w.account === detail.account.toLowerCase()
          )
        : undefined;
      const personWatch = threadWatch ? null : findMatchingPersonWatchForDetail(detail);
      if (!threadWatch && !personWatch) return;
      if (isRowHidden(detail.account, detail.threadId)) return;
      if (!mailPauseVerdictForAccount(pauseState, detail.account, new Date()).paused) return;
      const key = threadKey({ account: detail.account, threadId: detail.threadId });
      const existing = threadsRef.current.find((r) => threadKey(r) === key);
      if (!inboxShown && !existing) return;
      const cutOff = pauseCutOff(detail.account);
      const effectiveWatch: PausedThreadWatch = threadWatch ?? {
        id: personWatch!.id,
        account: detail.account.toLowerCase(),
        threadId: detail.threadId,
        addedAt: personWatch!.addedAt,
        expiresAt: personWatch!.expiresAt,
      };
      if (!hasNewerWatchedActivity(detail, existing, effectiveWatch, cutOff)) return;
      const summary = summaryFromWatchedDetail(detail, existing);
      if (!summary) return;
      if (!existing && inboxShown) insertedByWatchRef.current.add(key);
      if (personWatch) touchedByPersonWatchRef.current.add(key);
      setThreads((current) => {
        const next = applyWatchedRowChanges(current, [summary], new Set(), inboxShown);
        if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
        return next;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchesKey, personWatchesKey, inboxShown, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);

  React.useEffect(() => {
    if (!watches.length && !personWatches.length) return;
    const pausedEmails = () =>
      listEmails.filter((email) => mailPauseVerdictForAccount(pauseState, email, new Date()).paused);
    if (!pausedEmails().length) return;

    let live = true;
    let inFlight = false;
    let timer = 0;

    const resolvePending = async (account: string, pending: PausedThreadWatch[]) => {
      if (!pending.length) return;
      try {
        const params = new URLSearchParams({ folder: "sent", account, limit: "20" });
        const res = await mailApiJson<{ threads?: MailThreadSummary[] }>(
          `/api/mail/threads?${params.toString()}`
        );
        if (!live) return;
        const sentRows = Array.isArray(res?.threads) ? res.threads : [];
        const oldestWatch = Math.min(...pending.map((w) => w.addedAt));
        const recent = sentRows.filter((r) => {
          const at = r.lastAt ? Date.parse(r.lastAt) : NaN;
          return !Number.isFinite(at) || at >= oldestWatch - 120_000;
        });
        for (const row of recent.slice(0, 10)) {
          if (!live) return;
          const remaining = pendingWatchesFor(account);
          if (!remaining.length) break;
          const tParams = new URLSearchParams({ account, id: row.threadId, markRead: "0" });
          const detailRes = await mailApiJson<{ thread?: MailThreadDetail }>(
            `/api/mail/thread?${tParams.toString()}`
          ).catch(() => null);
          if (!live) return;
          const detail = detailRes?.thread;
          if (!detail) continue;
          for (const w of remaining) {
            if (
              matchPendingWatch(w, {
                subject: detail.subject || row.subject,
                lastAt: row.lastAt,
                messages: detail.messages,
              })
            ) {
              resolvePendingWatch(w.id, detail.threadId);
            }
          }
        }
      } catch {
        /* try again on the next poll */
      }
    };

    const tick = async () => {
      if (!live || inFlight) return;
      const paused = pausedEmails();
      if (!paused.length) return;
      inFlight = true;
      try {
        const pausedSet = new Set(paused.map((e) => e.toLowerCase()));
        // 1. Resolve any pending watches from newly sent emails (inbox view only).
        if (inboxShown) {
          for (const account of paused) {
            const pending = pendingWatchesFor(account);
            if (pending.length) await resolvePending(account, pending);
          }
        }
        if (!live) return;

        // 2. Check each resolved watch belonging to a paused mailbox.
        const currentByKey = new Map(
          threadsRef.current.map((row) => [threadKey(row), row] as const)
        );
        const updates: MailThreadSummary[] = [];
        const refreshedKeys: { account: string; threadId: string }[] = [];

        for (const w of listPausedWatches()) {
          if (!live) break;
          if (!w.threadId || !pausedSet.has(w.account)) continue;
          if (isRowHidden(w.account, w.threadId)) continue;
          const key = threadKey({ account: w.account, threadId: w.threadId });
          const existing = currentByKey.get(key);
          if (!inboxShown && !existing) continue;
          const params = new URLSearchParams({
            account: w.account,
            id: w.threadId,
            markRead: "0",
          });
          const res = await mailApiJson<{ thread?: MailThreadDetail }>(
            `/api/mail/thread?${params.toString()}`
          ).catch(() => null);
          if (!live) break;
          // The reader may have deleted or unwatched the thread while the
          // check was in flight; never put it back into the paused inbox.
          if (!isThreadWatchedWhilePaused(w.account, w.threadId)) continue;
          if (isRowHidden(w.account, w.threadId)) continue;
          const detail = res?.thread;
          if (!detail || !detail.messages.length) continue;
          const cutOff = pauseCutOff(detail.account);
          if (!hasNewerWatchedActivity(detail, existing, w, cutOff)) continue;
          const summary = summaryFromWatchedDetail(detail, existing);
          if (!summary) continue;
          if (!existing && inboxShown) insertedByWatchRef.current.add(key);
          updates.push(summary);
          refreshedKeys.push({ account: detail.account, threadId: detail.threadId });
        }

        // 3. Check each active person or group watch against paused mailboxes.
        const activePeople = listPausedPersonWatches();
        if (inboxShown && activePeople.length) {
          await pollAllPersonWatches({
            paused,
            activePeople,
            currentByKey,
            handledKeys: new Set(updates.map(threadKey)),
            insertedByWatch: insertedByWatchRef.current,
            touchedByPersonWatch: touchedByPersonWatchRef.current,
            updates,
            refreshedKeys,
            isLive: () => live,
            isRowHidden,
          });
        }

        if (!live || !updates.length) return;
        setThreads((current) => {
          const liveUpdates = updates.filter(
            (u) =>
              (isThreadWatchedWhilePaused(u.account, u.threadId) || isThreadSummaryWatchedByPerson(u)) &&
              !isRowHidden(u.account, u.threadId)
          );
          if (!liveUpdates.length) return current;
          const next = applyWatchedRowChanges(current, liveUpdates, new Set(), inboxShown);
          if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
          return next;
        });
        for (const item of refreshedKeys) {
          onUpdatedRef.current?.(item.account, item.threadId);
        }
      } finally {
        inFlight = false;
        if (live) {
          window.clearTimeout(timer);
          timer = window.setTimeout(() => void tick(), WATCHED_POLL_MS);
        }
      }
    };

    const onFocus = () => void tick();
    window.addEventListener("focus", onFocus);

    const unlisten: (() => void)[] = [];
    const tauriEvent = (
      window as unknown as {
        __TAURI__?: { event?: { listen: (name: string, cb: () => void) => Promise<() => void> } };
      }
    ).__TAURI__?.event;
    if (tauriEvent?.listen) {
      for (const name of ["mail-sync-new", "mail-sync-sent"]) {
        void tauriEvent
          .listen(name, () => void tick())
          .then((fn) => {
            if (!live) fn();
            else unlisten.push(fn);
          })
          .catch(() => {});
      }
    }

    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      for (const fn of unlisten) fn();
    };
    // listEmails and watches are tracked through their stable keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxShown, emailsKey, watchesKey, personWatchesKey, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);
}

/** Runs both paused-inbox overlays (waking snoozes and watched replies). */
export function usePausedInboxOverlays(input: {
  inboxShown: boolean;
  listEmails: string[];
  pauseState: MailPauseState;
  threadsRef: React.MutableRefObject<MailThreadSummary[]>;
  setThreads: React.Dispatch<React.SetStateAction<MailThreadSummary[]>>;
  viewerId: string;
  listCacheKey: string;
  hiddenRowsRef?: React.RefObject<HiddenRows>;
  listViewIdRef?: React.RefObject<string>;
}) {
  usePausedSnoozeWakes(input);
  usePausedWatchedThreads(input);
}
