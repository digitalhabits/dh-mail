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
import { usePausedWatches } from "@/components/mail/use-paused-watches";
import { mailApiJson } from "@/lib/mail/api";
import { pauseCutOff } from "@/lib/mail/pause-cut-off";
import {
  isThreadWatchedWhilePaused,
  listPausedWatches,
  pendingWatchesFor,
  resolvePendingWatch,
  type PausedThreadWatch,
} from "@/lib/mail/pause-watch";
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

export function usePausedWatchedThreads({
  inboxShown,
  listEmails,
  pauseState,
  threadsRef,
  setThreads,
  viewerId,
  listCacheKey,
  onWatchedThreadUpdated,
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
}) {
  const watches = usePausedWatches();
  const emailsKey = listEmails.join("|");
  const watchesKey = watches.map((w) => `${w.id}:${w.account}:${w.threadId ?? ""}`).join("|");
  const onUpdatedRef = React.useRef(onWatchedThreadUpdated);
  onUpdatedRef.current = onWatchedThreadUpdated;

  /** Resolved watches seen on the prior render, to detect Stop or expiry. */
  const prevWatchedRef = React.useRef<Map<string, { account: string; threadId: string; wasArchived: boolean }>>(
    new Map()
  );
  /** Rows inserted into Inbox only because of a watch (absent before watch). */
  const insertedByWatchRef = React.useRef<Set<string>>(new Set());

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
        const next = applyWatchedRowChanges(current, updates, removals, inboxShown);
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

  // Apply fresh watched details pushed by an open ThreadPane in the same step.
  React.useEffect(() => {
    if (!watches.length) return;
    return subscribeWatchedThreadDetail((detail) => {
      if (!isThreadWatchedWhilePaused(detail.account, detail.threadId)) return;
      if (!mailPauseVerdictForAccount(pauseState, detail.account, new Date()).paused) return;
      const key = threadKey({ account: detail.account, threadId: detail.threadId });
      const existing = threadsRef.current.find((r) => threadKey(r) === key);
      if (!inboxShown && !existing) return;
      const watch = listPausedWatches().find(
        (w) => w.threadId === detail.threadId && w.account === detail.account.toLowerCase()
      );
      if (!watch) return;
      const cutOff = pauseCutOff(detail.account);
      if (!hasNewerWatchedActivity(detail, existing, watch, cutOff)) return;
      const summary = summaryFromWatchedDetail(detail, existing);
      if (!summary) return;
      if (!existing && inboxShown) insertedByWatchRef.current.add(key);
      setThreads((current) => {
        const next = applyWatchedRowChanges(current, [summary], new Set(), inboxShown);
        if (next !== current) patchCachedThreads(viewerId, listCacheKey, next);
        return next;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchesKey, inboxShown, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);

  React.useEffect(() => {
    if (!watches.length) return;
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

        if (!live || !updates.length) return;
        setThreads((current) => {
          const next = applyWatchedRowChanges(current, updates, new Set(), inboxShown);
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
  }, [inboxShown, emailsKey, watchesKey, pauseState, setThreads, threadsRef, viewerId, listCacheKey]);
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
}) {
  usePausedSnoozeWakes(input);
  usePausedWatchedThreads(input);
}
