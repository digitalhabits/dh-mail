"use client";

/**
 * Every mailbox's sync state, live.
 *
 * Seeded from the store, then kept current by the worker's `mail-sync-state`
 * events. The list shows a line from it while a mailbox is being read for
 * the first time, and when a sync is paused with a reason.
 */

import * as React from "react";

import { forgetSyncStates, syncStates, SYNC_CHANGED_WINDOW_EVENT, SYNC_STATE_WINDOW_EVENT } from "@/lib/mail/local-store";
import { mailSay } from "@/lib/mail/i18n";
import { plainMailError } from "@/lib/mail/plain-mail-error";
import { mailProviderFor, mailProviderLabel, useIsOutlookAccount } from "@/lib/mail/use-outlook-accounts";
import { toast } from "@/lib/mail/toast";
import type { MailSyncState } from "@/lib/mail/store/types";

type TauriEvent = {
  listen?: (
    name: string,
    handler: (event: { payload: unknown }) => void
  ) => Promise<() => void>;
};

function sorted(list: MailSyncState[]): MailSyncState[] {
  return [...list].sort(
    (a, b) => a.account.localeCompare(b.account) || a.folder.localeCompare(b.folder)
  );
}

/** The stuck messages already told of, by "account|id", for this run of the app. */
const toldStuck = new Set<string>();

export function useMailSyncStates(): MailSyncState[] {
  const [states, setStates] = React.useState<MailSyncState[]>([]);
  /**
   * Which server refused, so the line names the mailbox's own.
   *
   * Through a ref, and set in an effect of its own: the listeners below
   * are registered once, and putting this in their deps would tear the
   * worker's three listeners down and build them again every time the set
   * of Outlook mailboxes loads.
   */
  const isOutlookAccount = useIsOutlookAccount();
  const isOutlookRef = React.useRef(isOutlookAccount);
  React.useEffect(() => {
    isOutlookRef.current = isOutlookAccount;
  }, [isOutlookAccount]);
  React.useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void syncStates().then((list) => {
      if (!cancelled) setStates(sorted(list));
    });
    const onWindowState = (event: Event) => {
      const next = (event as CustomEvent<MailSyncState>).detail;
      if (!next?.account) return;
      setStates((prev) => {
        const rest = prev.filter(
          (s) => !(s.account === next.account && s.folder === (next.folder ?? ""))
        );
        return sorted([...rest, { ...next, folder: next.folder ?? "" }]);
      });
    };
    window.addEventListener(SYNC_STATE_WINDOW_EVENT, onWindowState);
    /*
      Read every state again when the window gets the focus back, and when
      new mail lands. A reconnect, or a state some other path wrote, sends
      no state event. Without this, a "sync paused" line stays after the
      reader signs in again and the mailbox syncs.
    */
    const reread = () => {
      forgetSyncStates();
      void syncStates().then((list) => {
        if (!cancelled) setStates(sorted(list));
      });
    };
    window.addEventListener("focus", reread);
    window.addEventListener(SYNC_CHANGED_WINDOW_EVENT, reread);
    const tauriEvent = (window as unknown as { __TAURI__?: { event?: TauriEvent } }).__TAURI__?.event;
    if (tauriEvent?.listen) {
      void tauriEvent
        .listen("mail-sync-state", (event) => {
          const next = event.payload as MailSyncState;
          if (!next?.account) return;
          forgetSyncStates();
          setStates((prev) => {
            const rest = prev.filter(
              (s) => !(s.account === next.account && s.folder === (next.folder ?? ""))
            );
            // In one order, whatever moved. If not, the mailboxes swap places
            // with every batch when the freshest goes to the end.
            return sorted([...rest, { ...next, folder: next.folder ?? "" }]);
          });
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }
    // The server refused an action for good: the copy was reverted by the
    // next pass, and the reader is told which thread and why.
    let unlistenFailed: (() => void) | null = null;
    if (tauriEvent?.listen) {
      void tauriEvent
        .listen("mail-sync-action-failed", (event) => {
          const detail = event.payload as { account?: string; kind?: string; error?: string };
          const account = detail.account ?? "";
          toast.error(
            mailSay("actionRefused", {
              provider: mailProviderLabel(mailProviderFor(account, isOutlookRef.current)),
              kind: detail.kind ?? "",
              account,
            }),
            { description: detail.error }
          );
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlistenFailed = fn;
        })
        .catch(() => {});
    }
    // A message that could not go for ten minutes, said once per message:
    // the worker says it again every pass while the server stays out of
    // reach. Before, nothing was said, and the message showed as sent.
    let unlistenStuck: (() => void) | null = null;
    if (tauriEvent?.listen) {
      void tauriEvent
        .listen("mail-sync-send-stuck", (event) => {
          const detail = event.payload as { account?: string; messages?: { id: number; subject?: string }[] };
          for (const m of detail.messages ?? []) {
            const key = `${detail.account ?? ""}|${m.id}`;
            if (toldStuck.has(key)) continue;
            toldStuck.add(key);
            toast.error(mailSay("sendStuck", { subject: m.subject || "(no subject)" }), {
              description: mailSay("sendStuckDetail"),
              duration: 15_000,
            });
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlistenStuck = fn;
        })
        .catch(() => {});
    }
    let unlistenSend: (() => void) | null = null;
    if (tauriEvent?.listen) {
      void tauriEvent
        .listen("mail-sync-send-failed", (event) => {
          const detail = event.payload as { subject?: string; error?: string };
          const reason = detail.error ? plainMailError(detail.error, "") : "";
          toast.error(mailSay("sendRefused", { subject: detail.subject || "(no subject)" }), {
            description: `${reason} ${mailSay("keptInOutbox")}`.trim(),
            duration: 15_000,
          });
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlistenSend = fn;
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      window.removeEventListener(SYNC_STATE_WINDOW_EVENT, onWindowState);
      window.removeEventListener("focus", reread);
      window.removeEventListener(SYNC_CHANGED_WINDOW_EVENT, reread);
      unlisten?.();
      unlistenFailed?.();
      unlistenSend?.();
      unlistenStuck?.();
    };
  }, []);
  return states;
}
