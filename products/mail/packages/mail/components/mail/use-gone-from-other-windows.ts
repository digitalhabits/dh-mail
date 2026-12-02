"use client";

/*
 * A thread archived, deleted or moved in another window (the thread window
 * a double-click opens): the list drops its row at once, as its own Archive
 * does, rather than at the reload that follows (use-thread-list-data). The
 * reload waited 400ms and then asked the provider, which can still list the
 * thread for a moment, so the row stayed on screen after its window had
 * closed (Ulrik, 2026-12-02).
 *
 * Two channels, as for the sent signal: a storage write for browsers, and
 * the desktop shell's "mail-changed" event, where storage events between
 * windows are unreliable. Only a signal that says `gone` drops a row: the
 * same signal also says a thread was marked read or unread.
 */

import * as React from "react";

import { MAIL_CHANGED_KEY } from "@/lib/mail/storage-keys";

type Gone = { account: string; threadId: string };

function goneIn(value: unknown): Gone | null {
  const v = value as { account?: unknown; threadId?: unknown; gone?: unknown } | null;
  if (!v || v.gone !== true) return null;
  if (typeof v.account !== "string" || typeof v.threadId !== "string") return null;
  return { account: v.account, threadId: v.threadId };
}

export function useGoneFromOtherWindows(onGone: (thread: Gone) => void): void {
  const onGoneRef = React.useRef(onGone);
  React.useLayoutEffect(() => {
    onGoneRef.current = onGone;
  });
  React.useEffect(() => {
    const take = (value: unknown) => {
      const gone = goneIn(value);
      if (gone) onGoneRef.current(gone);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== MAIL_CHANGED_KEY || !event.newValue) return;
      try {
        take(JSON.parse(event.newValue));
      } catch {
        /* not ours */
      }
    };
    window.addEventListener("storage", onStorage);
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    const events = (
      window as unknown as {
        __TAURI__?: {
          event?: {
            listen?: (name: string, handler: (event: { payload?: unknown }) => void) => Promise<() => void>;
          };
        };
      }
    ).__TAURI__?.event;
    if (events?.listen) {
      void events
        .listen("mail-changed", (event) => take(event.payload))
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
      unlisten?.();
    };
  }, []);
}
