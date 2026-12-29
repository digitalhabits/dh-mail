"use client";

/*
 * Send, forward, the outbox and Undo for the open thread, off the pane
 * component: the message that goes out, the bubble that stands in the
 * thread before the provider has it, the few seconds in which Send can be
 * taken back, and the retry after a failure.
 *
 * This hook reads the composer and does not own it. It receives the fields
 * that it reads, one by one, and each dependency list names exactly those
 * fields. `reply` changes on each keystroke, so a list that names more than
 * a callback reads makes that callback again on each key press. A list that
 * names less sends the value of an earlier render, which happened three
 * times. If a callback needs a new value, add it to the input and to that
 * callback's list, and to no other.
 *
 * It writes the composer in three ways only: `closeComposer` after a send,
 * `restoreComposer` for Undo and for a forward that failed, and
 * `handOverComposer` in the reply window, which hands its message to the
 * main window to send (use-send-launch.ts). Its two effects
 * only keep a ref up to date: is the pane still here, and is a composer
 * open. The pane keeps the two effects that clear the outbox, at the place
 * where they always ran, and they write through `resetOutbox` and
 * `dropSettledOutboxRows`.
 *
 * Every message waits out the Undo count: a reply, a reply under a new
 * subject, and a forward. A reaction and a message that Outlook holds until
 * a set time do not, and each says why where it is sent. The count itself
 * is `runSendLaunch` in send-launch.ts.
 *
 * New work on sending goes in this file, not in ThreadPane.
 */

import { plainMailError } from "@/lib/mail/plain-mail-error";
import type { ScheduledOriginal } from "@/lib/mail/scheduled-replace";
import { sendLaterNotice } from "@/lib/mail/use-outlook-accounts";
import * as React from "react";
import { toast } from "@/lib/mail/toast";
import { sayDone } from "@/lib/mail/undo-slot";
import { promisesAnAttachment } from "@/lib/mail/attachment-hint";
import {
  quotedReplyMessage,
  reactionMessage,
} from "@/lib/mail/reaction-message";
import { dropHeldSend } from "@/components/mail/send-launch";
import { useSendLaunch, type Deliver } from "@/components/mail/use-send-launch";
import { formatSnoozeWakeLabel } from "@/components/mail/SnoozeMenu";
import { bodyHasContent, bodyHasPicture, bodyToEmailHtml } from "@/lib/client-email-html";
import { whySendStops } from "@/lib/mail/send-check";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import { noteReplyUnderNewSubject } from "@/components/mail/reply-link-note";
import type { MailChatRef } from "@/lib/mail/chat-types";
import {
  flattenRecipientsForSend,
  formatRecipientSummary,
  recipientsFromEmails,
  type MailRecipient,
} from "@/lib/mail/contact-list-types";
import { startTeamFollowUp } from "@/components/mail/team-layer";
import type { MailMessage, MailThreadDetail } from "@/lib/mail/types";
import { mailSay } from "@/lib/mail/i18n";
import {
  OutboxEntry,
  scheduleThreadRefetchAfterSend,
  type ComposerMode,
} from "@/components/mail/thread-messages";
import type { OlderThreadPart } from "@/components/mail/use-thread-stream";
import type {
  ReadableThreadAttachment,
  TeamSendAnswer,
} from "@/components/mail/team-layer-types";
import type { useDraftAttachments } from "@/components/mail/draft-attachments";
import type { useThreadComposer } from "@/components/mail/use-thread-composer";
import { readyAttachmentsForDraft } from "@/lib/mail/local-drafts";
import { newRfcMessageId, normalizeRfcMessageId } from "@/lib/mail/rfc-message-id";
import { forwardPayload } from "@/components/mail/forward-payload";
import { isThreadWatchedWhilePaused, watchThreadWhilePaused } from "@/lib/mail/pause-watch";


/** The quoted message as a send carries it. */
type QuotePayload = Parameters<typeof quotedReplyMessage>[1];
/** What a reaction says it answers. */
type ReactionQuote = Parameters<typeof reactionMessage>[1];
type Strip = ReturnType<typeof useDraftAttachments>;
type Composer = ReturnType<typeof useThreadComposer>;

/** What the pane hands to useThreadSend. */
export type ThreadSendInput = {
  account: string;
  threadId: string;
  thread: MailThreadDetail | null;
  olderParts: OlderThreadPart[];
  setThread: React.Dispatch<React.SetStateAction<MailThreadDetail | null>>;
  // The composer's fields that a send reads — see the top of the file.
  mode: ComposerMode | null;
  reply: string;
  replyText: string;
  subjectDraft: string;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  showCc: boolean;
  bccList: MailRecipient[];
  editRecipients: boolean;
  includeSignature: boolean;
  /** The message's own copy of the signature; null when it is the saved one. */
  signatureHtml: string | null;
  fromAccount: string;
  quoteMessageId: string | null;
  replacesScheduled: ScheduledOriginal | null;
  updateRecordsAfterSend: boolean;
  // What the pane works out from them and from the thread.
  forwardSource: MailMessage | undefined;
  /** The box under a forward, so that Undo can put it back. */
  forwardFiles: boolean;
  restoreForwardBoxes: (boxes: { includeFiles: boolean }) => void;
  outgoingSubject: string;
  replySubject: string;
  startsNewThread: boolean;
  quotePayload: QuotePayload;
  historyAppendix: { text: string; html: string } | null;
  /** The strip as it stands, so that Undo after Send can put it back. */
  attachItems: Strip["items"];
  attachmentPayload: Strip["payload"];
  attachmentsReady: boolean;
  closeComposer: Composer["close"];
  restoreComposer: Composer["restore"];
  handOverComposer: Composer["handOver"];
  /** This pane is the floating card, or the reply window. */
  floating?: boolean;
  /** This pane is the reply window: Send hands the message to the main window. */
  handsOverSend?: boolean;
  focusReply: (caret?: number | null) => void;
  /** Closes the floating card, when this pane is the card. */
  closeFloatingCardRef: React.RefObject<() => void>;
  /** The provider draft this composer was opened from, if any. */
  importedDraftRef: React.RefObject<string | null>;
  loadScheduled: () => Promise<void> | void;
  readableAttachments: ReadableThreadAttachment[];
  recordsChanged: () => void;
  onSent?: (accountEmail: string) => void;
  onChatPromoted: (chat: MailChatRef) => void;
  onChatThreadChanged: (
    threadId: string,
    chat: MailChatRef,
    focusMessageId?: string
  ) => void;
};

export function useThreadSend(input: ThreadSendInput) {
  const {
    account,
    threadId,
    thread,
    olderParts,
    setThread,
    mode,
    reply,
    replyText,
    subjectDraft,
    toList,
    ccList,
    showCc,
    bccList,
    editRecipients,
    includeSignature,
    signatureHtml,
    fromAccount,
    quoteMessageId,
    replacesScheduled,
    updateRecordsAfterSend,
    forwardSource,
    forwardFiles,
    restoreForwardBoxes,
    outgoingSubject,
    replySubject,
    startsNewThread,
    quotePayload,
    historyAppendix,
    attachItems,
    attachmentPayload,
    attachmentsReady,
    closeComposer,
    restoreComposer,
    handOverComposer,
    floating,
    handsOverSend,
    focusReply,
    closeFloatingCardRef,
    importedDraftRef,
    loadScheduled,
    readableAttachments,
    onSent,
    onChatPromoted,
    onChatThreadChanged,
  } = input;
  const { clearForgottenAttachment, confirmingIds, dispatchOutboxSend, forgottenAttachment, outbox, paneAliveRef, putBackFromOutbox, sending, setConfirmingIds, setForgottenAttachment, setOutbox } = useSendOutbox({ account, focusReply, mode, onChatPromoted, onChatThreadChanged, onSent, readableAttachments, restoreComposer, restoreForwardBoxes, setThread, threadId });
  const { armedSendAt, armedSendAtRef, replacesRef, restoreArmedSendAt, setArmedSendAt } = useSendSchedule({ mode, replacesScheduled });
  const { deliver } = useSendLaunch({ account, closeComposer, closeFloatingCardRef, dispatchOutboxSend, floating, handOverComposer, handsOverSend, loadScheduled, mode, paneAliveRef, putBackFromOutbox, readableAttachments, restoreArmedSendAt, setArmedSendAt, setOutbox, setThread, threadId });
  const { cancelOutboxSend, editOutboxSend, retryOutboxSend, send } = useSendReply({ account, armedSendAtRef, attachItems, attachmentPayload, attachmentsReady, bccList, ccList, deliver, dispatchOutboxSend, editRecipients, fromAccount, historyAppendix, importedDraftRef, includeSignature, mode, olderParts, outbox, outgoingSubject, putBackFromOutbox, quoteMessageId, quotePayload, replacesRef, reply, replyText, sending, setForgottenAttachment, setOutbox, setThread, showCc, signatureHtml, startsNewThread, subjectDraft, thread, threadId, toList, updateRecordsAfterSend });
  const { dropSettledOutboxRows, resetOutbox, sendForward, sendQuickReply } = useSendOthers({ account, attachItems, attachmentPayload, attachmentsReady, bccList, ccList, deliver, dispatchOutboxSend, editRecipients, forwardFiles, forwardSource, fromAccount, includeSignature, olderParts, outgoingSubject, quoteMessageId, quotePayload, replacesRef, reply, replySubject, replyText, sending, setConfirmingIds, setOutbox, setThread, showCc, signatureHtml, subjectDraft, thread, threadId, toList });

  return {
    armedSendAt,
    setArmedSendAt,
    sending,
    outbox,
    confirmingIds,
    forgottenAttachment,
    clearForgottenAttachment,
    send,
    sendForward,
    sendQuickReply,
    retryOutboxSend,
    editOutboxSend,
    cancelOutboxSend,
    resetOutbox,
    dropSettledOutboxRows,
  };
}

/** The Outbox of this thread: what is sending, what waits, what came back, and the send that the Outbox runs. */
export function useSendOutbox({
  account,
  focusReply,
  mode,
  onChatPromoted,
  onChatThreadChanged,
  onSent,
  readableAttachments,
  restoreComposer,
  restoreForwardBoxes,
  setThread,
  threadId,
}: Pick<ThreadSendInput, "account" | "focusReply" | "mode" | "onChatPromoted" | "onChatThreadChanged" | "onSent" | "readableAttachments" | "restoreComposer" | "restoreForwardBoxes" | "setThread" | "threadId">) {
  const [sending, setSending] = React.useState(false);
  /** Optimistic sends keyed by local-* message id (pending / failed). */
  const [outbox, setOutbox] = React.useState<Record<string, OutboxEntry>>({});
  /** Brief color-in flash after the provider accepts a send. */
  const [confirmingIds, setConfirmingIds] = React.useState<Set<string>>(
    () => new Set()
  );
  /** A send held back because the words promise a file and none is on it. */
  const [forgottenAttachment, setForgottenAttachment] = React.useState<{
    sendAt?: string;
    extras?: { updateRecords?: boolean };
  } | null>(null);
  const clearForgottenAttachment = React.useCallback(
    () => setForgottenAttachment(null),
    []
  );
  /**
   * Is the pane still here, and is a composer open in it.
   *
   * A send settles seconds after Send was pressed. By then the reader can be
   * in another thread, or writing something else in this one. A forward that
   * failed comes back into the composer only when there is a pane to come
   * back to and nothing in it to write over.
   */
  const paneAliveRef = React.useRef(true);
  React.useEffect(() => {
    paneAliveRef.current = true;
    return () => {
      paneAliveRef.current = false;
    };
  }, []);
  const composerOpenRef = React.useRef(false);
  React.useEffect(() => {
    composerOpenRef.current = Boolean(mode);
  }, [mode]);
  /**
   * Take a held or failed message back into the composer, as it was written.
   *
   * Given the entry, not read from `outbox`: Undo reads the newest outbox,
   * but a failure is handled by the send that made it, which knows its entry
   * and may be older than the newest render.
   */
  const putBackFromOutbox = React.useCallback(
    (localId: string, entry: OutboxEntry, original: ScheduledOriginal | null = null) => {
      void dropHeldSend(localId);
      setOutbox((prev) => {
        if (!(localId in prev)) return prev;
        const next = { ...prev };
        delete next[localId];
        return next;
      });
      setThread((current) =>
        current
          ? {
              ...current,
              messages: current.messages.filter((m) => m.id !== localId),
            }
          : current
      );
      restoreComposer(
        {
          mode: entry.mode,
          reply: entry.reply,
          subject: entry.subject,
          toList: entry.toList,
          ccList: entry.ccList,
          showCc: entry.showCc,
          bccList: entry.bccList ?? [],
          editRecipients: entry.editRecipients,
          includeSignature: entry.includeSignature,
          signatureHtml: entry.signatureHtml,
          fromAccount: entry.fromAccount,
          updateRecordsAfterSend: Boolean(entry.request.updateCrmNotes),
          replacesScheduled: original,
          // A forward names the message it carries. A reply leaves the pick
          // as it is, which is what it always did.
          ...(entry.forward
            ? { quoteMessageId: entry.forward.quoteMessageId }
            : {}),
        },
        // The files that Send took out of the strip. A reaction has none.
        entry.attachments ?? []
      );
      if (entry.forward) {
        restoreForwardBoxes({ includeFiles: entry.forward.includeFiles });
      }
      focusReply();
    },
    [focusReply, restoreComposer, restoreForwardBoxes, setThread]
  );
  const markOutboxConfirmed = React.useCallback((localId: string) => {
    setOutbox((prev) => {
      if (!(localId in prev)) return prev;
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setConfirmingIds((cur) => new Set(cur).add(localId));
    window.setTimeout(() => {
      setConfirmingIds((cur) => {
        if (!cur.has(localId)) return cur;
        const next = new Set(cur);
        next.delete(localId);
        return next;
      });
    }, 220);
  }, []);
  const outboxRef = React.useRef(outbox);
  React.useInsertionEffect(() => {
    outboxRef.current = outbox;
  });
  /*
    Listen for background outbox worker events (`mail-sync-sent`,
    `mail-sync-send-failed`, `mail-sync-send-stuck`). While a message is
    persisted in SQLite outbox, its bubble stays dashed until the worker
    confirms delivery, and updates live if the network drops or the server
    refuses it.
  */
  React.useEffect(() => {
    const tauriEvent = (
      window as unknown as {
        __TAURI__?: {
          event?: {
            listen: (
              name: string,
              cb: (ev: { payload?: Record<string, unknown> }) => void
            ) => Promise<() => void>;
          };
        };
      }
    ).__TAURI__?.event;
    if (!tauriEvent?.listen) return;
    let cancelled = false;
    const unlisten: (() => void)[] = [];
    const matchLocal = (payload?: Record<string, unknown>): [string, OutboxEntry] | null => {
      if (!payload) return null;
      const id = typeof payload.id === "number" ? payload.id : null;
      const rfc = normalizeRfcMessageId(
        typeof payload.rfcMessageId === "string" ? payload.rfcMessageId : null
      );
      for (const [localId, entry] of Object.entries(outboxRef.current)) {
        if (id != null && entry.outboxId === id) return [localId, entry];
        if (rfc && normalizeRfcMessageId(entry.request.rfcMessageId) === rfc) {
          return [localId, entry];
        }
      }
      return null;
    };
    const bind = (name: string, cb: (ev: { payload?: Record<string, unknown> }) => void) => {
      void tauriEvent
        .listen(name, cb)
        .then((fn) => {
          if (cancelled) fn();
          else unlisten.push(fn);
        })
        .catch(() => {});
    };
    bind("mail-sync-sent", (ev) => {
      const hit = matchLocal(ev.payload);
      if (!hit) return;
      const [localId, entry] = hit;
      markOutboxConfirmed(localId);
      if (entry.forward) {
        sayDone(mailSay("forwardedTo", { who: entry.forward.who }));
      } else if (entry.startsNewThread) {
        sayDone(mailSay("sent"));
        noteReplyUnderNewSubject(account, threadId, entry);
      }
      onSent?.(entry.request.account);
      scheduleThreadRefetchAfterSend(account, threadId, setThread);
    });
    bind("mail-sync-send-failed", (ev) => {
      const hit = matchLocal(ev.payload);
      if (!hit) return;
      const [localId, entry] = hit;
      const unconfirmed = Boolean(ev.payload?.unconfirmed);
      const error = typeof ev.payload?.error === "string" ? ev.payload.error : undefined;
      setOutbox((prev) => ({
        ...prev,
        [localId]: { ...entry, status: unconfirmed ? "unconfirmed" : "failed", error },
      }));
    });
    bind("mail-sync-send-stuck", (ev) => {
      const messages = Array.isArray(ev.payload?.messages)
        ? (ev.payload.messages as { id?: number }[])
        : [];
      const stuckIds = new Set(messages.map((m) => m.id).filter((id): id is number => typeof id === "number"));
      const error = typeof ev.payload?.error === "string" ? ev.payload.error : undefined;
      if (!stuckIds.size) return;
      setOutbox((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [localId, entry] of Object.entries(prev)) {
          if (entry.outboxId != null && stuckIds.has(entry.outboxId)) {
            next[localId] = { ...entry, status: "stuck", error };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      cancelled = true;
      for (const fn of unlisten) fn();
    };
  }, [account, threadId, markOutboxConfirmed, onSent, setThread]);
  const dispatchOutboxSendRef = React.useRef<
    ((localId: string, entry: OutboxEntry) => Promise<void>) | null
  >(null);
  const dispatchOutboxSend = React.useCallback(
    async (localId: string, entry: OutboxEntry) => {
      setOutbox((prev) => ({
        ...prev,
        [localId]: { ...entry, status: "sending" },
      }));
      setSending(true);
      /*
        The records' follow-up runs after the send, not inside it: asked
        of the send route, the mail waited for the follow-up and nothing said so
        (team-layer `startTeamFollowUp`). So the route is not told.
      */
      const { updateCrmNotes: followUp, ...sendRequest } = entry.request;
      try {
        const json = await apiJson<
          TeamSendAnswer & {
            chat?: MailChatRef;
            threadId?: string;
            rotated?: boolean;
            rfcMessageId?: string;
            queued?: boolean;
            outboxId?: number;
          }
        >("/api/mail/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sendRequest),
        });
        void dropHeldSend(localId);
        if (followUp) {
          startTeamFollowUp({
            origin: { account, threadId },
            sent: {
              to: sendRequest.to,
              cc: sendRequest.cc,
              subject: sendRequest.subject,
              body: sendRequest.body,
            },
            attachments: readableAttachments,
          });
        }
        // A forward is not part of this conversation, so an answer about
        // the chat is not about this thread.
        if (
          !entry.forward &&
          json.rotated &&
          json.threadId &&
          json.threadId !== threadId &&
          json.chat
        ) {
          setOutbox((prev) => {
            const next = { ...prev };
            delete next[localId];
            return next;
          });
          setThread((current) =>
            current
              ? {
                  ...current,
                  messages: current.messages.filter((m) => m.id !== localId),
                }
              : current
          );
          onChatThreadChanged(json.threadId, json.chat);
          return;
        }
        if (json.chat && !entry.forward) {
          setThread((current) =>
            current ? { ...current, chat: json.chat } : current
          );
          onChatPromoted(json.chat);
        }
        if (json.queued) {
          // Persisted in the local SQLite outbox — keep the bubble dashed
          // until the worker emits `mail-sync-sent`.
          const offline = typeof navigator !== "undefined" && navigator.onLine === false;
          setOutbox((prev) => ({
            ...prev,
            [localId]: {
              ...entry,
              status: offline ? "waiting" : "sending",
              outboxId: json.outboxId,
              request: {
                ...entry.request,
                ...(json.rfcMessageId ? { rfcMessageId: json.rfcMessageId } : null),
              },
            },
          }));
          if (json.rfcMessageId) {
            setThread((current) =>
              current
                ? {
                    ...current,
                    messages: current.messages.map((m) =>
                      m.id === localId ? { ...m, rfcMessageId: json.rfcMessageId } : m
                    ),
                  }
                : current
            );
          }
          return;
        }
        // Provider accepted the send — color the bubble in. Thread refetch
        // still replaces local-* with the real message id when it appears.
        markOutboxConfirmed(localId);
        // The thread has no bubble for these, so the toast is all there is
        // to say it went.
        if (entry.forward) {
          sayDone(mailSay("forwardedTo", { who: entry.forward.who }));
        } else if (entry.startsNewThread) {
          sayDone(mailSay("sent"));
          noteReplyUnderNewSubject(account, threadId, entry);
          if (isThreadWatchedWhilePaused(account, threadId)) {
            watchThreadWhilePaused({
              account: entry.request.account,
              rfcMessageId: entry.request.rfcMessageId,
              subject: entry.request.subject,
              to: entry.request.to,
            });
          }
        }
        onSent?.(entry.request.account);
        scheduleThreadRefetchAfterSend(account, threadId, setThread);
      } catch (err) {
        /**
         * A forward has no bubble, so it has no red bubble with a retry to
         * come back to. It goes back into the composer, as it did before it
         * had a count: the words, the recipients and the files are there,
         * and Send is the retry. Only when the pane is still here and no
         * other message is being written in it. If not, the toast below
         * carries the retry, as it does for a reply.
         */
        if (entry.forward && paneAliveRef.current && !composerOpenRef.current) {
          putBackFromOutbox(localId, entry);
          toast.error(
            err instanceof Error ? err.message : "Couldn't forward",
            { duration: 15_000 }
          );
          return;
        }
        setOutbox((prev) => ({
          ...prev,
          [localId]: { ...entry, status: "failed" },
        }));
        /**
         * Said out loud, not only shown. The red bubble with its retry is
         * in this pane — and the count between Send and the send means the
         * reader may have archived the thread and be somewhere else by the
         * time it fails. A failure nobody is looking at is a reply that
         * silently never went.
         *
         * The toast's own retry works from anywhere: the request was
         * captured whole when Send was pressed, so posting it again needs
         * nothing from a pane that may be gone.
         */
        const firstTo = entry.request.to[0] ?? "the thread";
        const what = entry.forward ? "forward" : "reply";
        toast.error(`Your ${what} to ${firstTo} did not send`, {
          description: plainMailError(err),
          duration: 15_000,
          action: {
            label: "Retry",
            onClick: () => void dispatchOutboxSendRef.current?.(localId, entry),
          },
        });
      } finally {
        setSending(false);
      }
    },
    [
      account,
      threadId,
      onChatPromoted,
      onChatThreadChanged,
      readableAttachments,
      markOutboxConfirmed,
      onSent,
      setThread,
      putBackFromOutbox,
    ]
  );
  /* Through a ref so the failure toast's Retry reaches the newest version
     of the dispatch rather than the one closed over when it was shown. */
  React.useInsertionEffect(() => {
    dispatchOutboxSendRef.current = dispatchOutboxSend;
  });
  return { clearForgottenAttachment, confirmingIds, dispatchOutboxSend, forgottenAttachment, outbox, paneAliveRef, putBackFromOutbox, sending, setConfirmingIds, setForgottenAttachment, setOutbox };
}

/** A send set for later, and the scheduled message this one replaces. */
export function useSendSchedule({
  mode,
  replacesScheduled,
}: Pick<ThreadSendInput, "mode" | "replacesScheduled">) {
  /*
   * A time set in the Send later menu, not sent yet: the Send button says
   * "Send at …" and the next send — the button or the keys — goes then.
   */
  const [armedSendAt, setArmedSendAt] = React.useState<string | null>(null);
  const armedSendAtRef = React.useRef<string | null>(null);
  React.useInsertionEffect(() => {
    armedSendAtRef.current = armedSendAt;
  });
  /*
   * An edit of a scheduled reply opens with the original's time on its
   * Send: from the Scheduled list, from Undo and from the stored draft. A
   * closed composer has no time.
   */
  const replacesRef = React.useRef<ScheduledOriginal | null>(null);
  React.useInsertionEffect(() => {
    replacesRef.current = replacesScheduled;
  });
  /* Undo gives back the time that this message had on its Send, which is
     not always the original's. Null: it was to go now. */
  const undoneSendAtRef = React.useRef<string | null | undefined>(undefined);
  React.useEffect(() => {
    if (mode) return;
    setArmedSendAt(null);
    // Not used by the message it was for: it is not for the next one.
    undoneSendAtRef.current = undefined;
  }, [mode]);
  const restoreArmedSendAt = React.useCallback((sendAt: string | null, isEdit: boolean) => {
    if (isEdit) undoneSendAtRef.current = sendAt;
    setArmedSendAt(sendAt);
  }, []);
  React.useEffect(() => {
    if (!replacesScheduled) return;
    const undone = undoneSendAtRef.current;
    undoneSendAtRef.current = undefined;
    if (undone !== undefined) return;
    setArmedSendAt(Date.parse(replacesScheduled.sendAt) > Date.now() ? replacesScheduled.sendAt : null);
  }, [replacesScheduled]);
  return { armedSendAt, armedSendAtRef, replacesRef, restoreArmedSendAt, setArmedSendAt };
}

/** Sending the reply, and sending it again or editing it from the Outbox. */
export function useSendReply({
  account,
  armedSendAtRef,
  attachItems,
  attachmentPayload,
  attachmentsReady,
  bccList,
  ccList,
  deliver,
  dispatchOutboxSend,
  editRecipients,
  fromAccount,
  historyAppendix,
  importedDraftRef,
  includeSignature,
  mode,
  olderParts,
  outbox,
  outgoingSubject,
  putBackFromOutbox,
  quoteMessageId,
  quotePayload,
  replacesRef,
  reply,
  replyText,
  sending,
  setForgottenAttachment,
  setOutbox,
  setThread,
  showCc,
  signatureHtml,
  startsNewThread,
  subjectDraft,
  thread,
  threadId,
  toList,
  updateRecordsAfterSend,
}: { deliver: Deliver } &
  Pick<ReturnType<typeof useSendOutbox>, "dispatchOutboxSend" | "outbox" | "putBackFromOutbox" | "sending" | "setForgottenAttachment" | "setOutbox"> &
  Pick<ReturnType<typeof useSendSchedule>, "armedSendAtRef" | "replacesRef"> &
  Pick<ThreadSendInput, "account" | "attachItems" | "attachmentPayload" | "attachmentsReady" | "bccList" | "ccList" | "editRecipients" | "fromAccount" | "historyAppendix" | "importedDraftRef" | "includeSignature" | "mode" | "olderParts" | "outgoingSubject" | "quoteMessageId" | "quotePayload" | "reply" | "replyText" | "setThread" | "showCc" | "signatureHtml" | "startsNewThread" | "subjectDraft" | "thread" | "threadId" | "toList" | "updateRecordsAfterSend">) {
  const send = React.useCallback(async (
    sendAtPicked?: string,
    extras?: { updateRecords?: boolean },
    /* Set by the reminder's own Send, so the question is asked once. */
    pastAttachmentCheck?: boolean
  ) => {
    const sendAt = sendAtPicked ?? armedSendAtRef.current ?? undefined;
    // Taken now: the composer closes below, and closing forgets it.
    const original = replacesRef.current;
    const attachments = attachmentPayload();
    const flatTo = flattenRecipientsForSend(toList);
    const flatCc = flattenRecipientsForSend(ccList);
    if (
      !thread ||
      !flatTo.emails.length ||
      sending ||
      // The strip as shown, with a file that could not be read: that one
      // stops the send below, with words.
      (!bodyHasContent(reply) && !attachItems.length) ||
      !mode ||
      mode === "forward"
    ) {
      return;
    }
    const stop = whySendStops({ files: attachItems, ready: attachmentsReady, editorHtml: reply });
    if (stop) {
      toast.error(stop);
      return;
    }
    /*
      Somebody who wrote "attached" and attached nothing.

      Asked before the message goes, because afterwards the only remedy is
      a second message saying sorry. Only when the words promise a file and
      there is none, in the strip or in the text: a prompt that cries wolf is one people learn to click
      through, and then it is worth nothing on the day it is right.
    */
    if (
      !pastAttachmentCheck &&
      !attachments.length &&
      !bodyHasPicture(reply) &&
      promisesAnAttachment({
        subject: subjectDraft.trim() || thread.subject,
        bodyText: replyText,
      })
    ) {
      setForgottenAttachment({ sendAt, extras });
      return;
    }
    // Sending from another account: its Gmail doesn't know this threadId, so
    // we drop it and bcc the receiving account instead — the copy lands back
    // in the original thread there (threaded via the References header).
    const crossAccount = fromAccount !== account;
    const flatBcc = flattenRecipientsForSend(bccList);
    const bcc = [
      ...new Set([
        ...flatBcc.emails,
        ...flatBcc.bccEmails,
        ...flatTo.bccEmails,
        ...flatCc.bccEmails,
        ...(crossAccount ? [account] : []),
      ]),
    ];
    // Missing noQuote on older rows = former chat-mode (treat as on).
    const chatNoQuote = Boolean(
      thread.chat && thread.chat.noQuote !== false
    );
    /**
     * A reply to one message the reader picked, rather than to the thread.
     *
     * In a chat-style thread it carries that message in its body, in the
     * card a reaction uses: the history is dropped there, so without the
     * card the picked message would not show at either end.
     *
     * In an ordinary thread it is an ordinary reply. The history goes under
     * it as always, cut at the picked message (see `historyAppendix`). A card
     * on top looks wrong in Outlook or Spark, and leaving the history off
     * made the server mark the thread as chat style, so every later reply
     * lost its history too (reported 2026-11-10).
     */
    const pickedQuote = quoteMessageId && chatNoQuote ? quotePayload : undefined;
    const noQuote = chatNoQuote;
    const localId = `local-${Date.now()}`;
    const rfcMessageId = newRfcMessageId(fromAccount);
    const localQuote =
      !noQuote && historyAppendix
        ? { text: historyAppendix.text, html: historyAppendix.html }
        : null;
    const composed = quotedReplyMessage(
      replyText,
      pickedQuote,
      bodyHasContent(reply) ? bodyToEmailHtml(reply) : undefined
    );
    const replyHtml = bodyHasContent(reply) || pickedQuote
      ? composed.html
      : undefined;
    const entry: OutboxEntry = {
      status: "sending",
      mode,
      reply,
      subject: subjectDraft,
      startsNewThread,
      toList,
      ccList,
      showCc,
      bccList,
      editRecipients,
      includeSignature,
      signatureHtml,
      fromAccount,
      // Taken now: `closeComposer` below empties the strip.
      attachments: readyAttachmentsForDraft(attachItems),
      request: {
        account: fromAccount,
        to: flatTo.emails,
        cc: flatCc.emails.length ? flatCc.emails : undefined,
        bcc: bcc.length ? bcc : undefined,
        subject: outgoingSubject,
        body: composed.text,
        html: replyHtml,
        // Whatever was asked for. These are two different questions, so
        // leaving the history out does not turn the signature off: a reply
        // can leave the history out and still be signed.
        includeSignature,
        // Only a copy the writer changed: see `outgoingSignature`.
        signatureHtml: signatureHtml ?? undefined,
        threadId: crossAccount || startsNewThread ? undefined : threadId,
        inReplyTo: thread.reply.inReplyTo,
        references: thread.reply.references,
        rfcMessageId,
        // The tail is rebuilt from the thread, not inherited from the
        // mail being answered — so it survives a chat-style mail in the
        // middle, and ticking the box back on really brings it back.
        appendix:
          noQuote || !historyAppendix
            ? undefined
            : { text: historyAppendix.text, html: historyAppendix.html },
        noQuote: noQuote || undefined,
        // Sent from a draft the provider was holding — let it go once the
        // mail is away, or Outlook/Gmail keeps an unsent copy of it.
        discardProviderDraft: importedDraftRef.current ?? undefined,
        messageCount:
          olderParts.reduce((n, p) => n + p.messages.length, 0) +
          thread.messages.length,
        updateCrmNotes:
          (extras?.updateRecords || updateRecordsAfterSend) &&
          (mode === "reply" || mode === "replyAll")
            ? true
            : undefined,
        attachments: attachments.length ? attachments : undefined,
        sendAt,
      },
    };

    /* No bubble for a message that is not going into this thread now: one
       under a new subject, and one that the provider holds until a time. */
    const bubble: MailMessage | null =
      sendAt || startsNewThread
        ? null
        : {
            id: localId,
            rfcMessageId,
            fromName: "You",
            fromEmail: fromAccount,
            toEmails: flatTo.emails,
            ccEmails: flatCc.emails,
            sentAt: new Date().toISOString(),
            // The bubble before the provider's copy lands shows what
            // actually went, quote card and all.
            bodyText: localQuote
              ? `${composed.text.trimEnd()}\n\n${localQuote.text}`
              : composed.text,
            bodyHtml: localQuote
              ? `${composed.html}${localQuote.html}`
              : composed.html,
            attachments: attachments.length
              ? attachments.map((a, i) => ({
                  attachmentId: `local-${i}`,
                  filename: a.filename,
                  mimeType: a.mimeType,
                  size: Math.floor(
                    (a.contentBase64.replace(/\s+/g, "").length * 3) / 4
                  ),
                }))
              : undefined,
            own: true,
            localOwnText: composed.text,
          };
    /* Send later: the notice, and the row that shows while it waits. */
    const later = sendAt
      ? {
          notice: await sendLaterNotice(entry.request.account, formatSnoozeWakeLabel(sendAt)),
          pending: {
            sendAt,
            account: entry.request.account,
            threadId: entry.request.threadId ?? "",
            toName: flatTo.emails[0] ?? "",
            subject: entry.request.subject,
            bodyText: composed.text,
            to: flatTo.emails,
            cc: flatCc.emails,
            status: "waiting" as const,
          },
        }
      : null;
    // The count, the bubble and Undo: see send-launch.ts. In the reply
    // window, the message goes to the main window for them.
    deliver({ account, threadId, localId, entry, bubble, quoteMessageId, original, later });
  }, [thread,
    reply,
    replyText,
    toList,
    ccList,
    bccList,
    sending,
    account,
    fromAccount,
    threadId,
    includeSignature,
    signatureHtml,
    quotePayload,
    // The pick, not only the quote. If the picked message is the newest one,
    // the quote is the same object with a pick and without one.
    quoteMessageId,
    historyAppendix,
    attachmentsReady,
    attachmentPayload,
    // The strip's files, which the outbox entry carries so that Undo puts
    // them back with the words.
    attachItems,
    olderParts,
    mode,
    showCc,
    editRecipients,
    updateRecordsAfterSend,
    deliver,
    // The subject the writer set. Without it the callback keeps the first
    // render's answer and sends the thread's own name over a changed one.
    outgoingSubject,
    // And the box it was typed in, which the outbox entry carries so that
    // Undo puts the subject back with the words.
    subjectDraft,
    startsNewThread,
    importedDraftRef,
    armedSendAtRef, replacesRef, setForgottenAttachment]);
  const retryOutboxSend = React.useCallback(
    (localId: string) => {
      const entry = outbox[localId];
      if (
        !entry ||
        (entry.status !== "failed" &&
          entry.status !== "unconfirmed" &&
          entry.status !== "waiting" &&
          entry.status !== "stuck") ||
        sending
      ) {
        return;
      }
      // Refresh the local bubble's sentAt so providers that rewrite Message-ID
      // (Outlook Graph) still match it after a long delay.
      setThread((current) =>
        current
          ? {
              ...current,
              messages: current.messages.map((m) =>
                m.id === localId ? { ...m, sentAt: new Date().toISOString() } : m
              ),
            }
          : current
      );
      if (entry.outboxId != null) {
        setOutbox((prev) => ({ ...prev, [localId]: { ...entry, status: "sending", error: undefined } }));
        void apiJson("/api/mail/outbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            account: entry.request.account,
            id: String(entry.outboxId),
            action: "retry",
          }),
        }).catch((err: unknown) => {
          setOutbox((prev) => ({
            ...prev,
            // Gmail could not be asked if it has the message: still not known.
            [localId]: {
              ...entry,
              status: entry.status === "unconfirmed" ? "unconfirmed" : "failed",
              error: plainMailError(err),
            },
          }));
        });
        return;
      }
      void dispatchOutboxSend(localId, entry);
    },
    [outbox, sending, dispatchOutboxSend, setOutbox, setThread]
  );
  /** Edit on a bubble that failed or is waiting: cancel any queued row and restore composer. */
  const editOutboxSend = React.useCallback(
    (localId: string) => {
      const entry = outbox[localId];
      if (!entry) return;
      if (entry.outboxId != null) {
        void apiJson("/api/mail/outbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            account: entry.request.account,
            id: String(entry.outboxId),
            action: "cancel",
          }),
        }).catch(() => {});
      }
      putBackFromOutbox(localId, entry);
    },
    [outbox, putBackFromOutbox]
  );
  /** Cancel/delete an unsent or failed local outbox bubble without reopening composer. */
  const cancelOutboxSend = React.useCallback(
    (localId: string) => {
      const entry = outbox[localId];
      if (!entry) return;
      void dropHeldSend(localId);
      if (entry.outboxId != null) {
        void apiJson("/api/mail/outbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            account: entry.request.account,
            id: String(entry.outboxId),
            action: "cancel",
          }),
        }).catch(() => {});
      }
      setOutbox((prev) => {
        if (!(localId in prev)) return prev;
        const next = { ...prev };
        delete next[localId];
        return next;
      });
      setThread((current) =>
        current
          ? { ...current, messages: current.messages.filter((m) => m.id !== localId) }
          : current
      );
    },
    [outbox, setOutbox, setThread]
  );
  return { cancelOutboxSend, editOutboxSend, retryOutboxSend, send };
}

/** Forwarding, the quick reply, and clearing the Outbox. */
export function useSendOthers({
  account,
  attachItems,
  attachmentPayload,
  attachmentsReady,
  bccList,
  ccList,
  deliver,
  dispatchOutboxSend,
  editRecipients,
  forwardFiles,
  forwardSource,
  fromAccount,
  includeSignature,
  olderParts,
  outgoingSubject,
  quoteMessageId,
  quotePayload,
  replacesRef,
  reply,
  replySubject,
  replyText,
  sending,
  setConfirmingIds,
  setOutbox,
  setThread,
  showCc,
  signatureHtml,
  subjectDraft,
  thread,
  threadId,
  toList,
}: { deliver: Deliver } &
  Pick<ReturnType<typeof useSendOutbox>, "dispatchOutboxSend" | "sending" | "setConfirmingIds" | "setOutbox"> &
  Pick<ReturnType<typeof useSendSchedule>, "replacesRef"> &
  Pick<ThreadSendInput, "account" | "attachItems" | "attachmentPayload" | "attachmentsReady" | "bccList" | "ccList" | "editRecipients" | "forwardFiles" | "forwardSource" | "fromAccount" | "includeSignature" | "olderParts" | "outgoingSubject" | "quoteMessageId" | "quotePayload" | "reply" | "replySubject" | "replyText" | "setThread" | "showCc" | "signatureHtml" | "subjectDraft" | "thread" | "threadId" | "toList">) {
  /**
   * Forward, with the same few seconds as a reply.
   *
   * A forward is the message most likely to go to the wrong person: the
   * recipient is typed fresh each time. So it is held like a reply. The whole request is made now, because the composer
   * closes now and the boxes under it reset. Undo puts all of it back.
   *
   * No bubble goes into this thread. The message is for somebody else, and
   * the toast says that it went.
   *
   * Send later: the time picked in the menu, and only that. The time a
   * composer holds on its button belongs to Edit on a scheduled reply, and
   * must not carry over into a forward. The message waits where a reply
   * waits (a draft this computer sends, or Outlook's own schedule). The words kept
   * for the list and for Edit carry the forwarded message as well
   * (`scheduledWords` in inbox-send.ts), so Edit does not lose it.
   */
  const sendForward = React.useCallback(async (sendAtPicked?: string) => {
    const sendAt = sendAtPicked;
    const flatTo = flattenRecipientsForSend(toList);
    const flatCc = flattenRecipientsForSend(ccList);
    if (!thread || !forwardSource || !flatTo.emails.length || sending) return;
    const stop = whySendStops({ files: attachItems, ready: attachmentsReady, editorHtml: reply });
    if (stop) {
      toast.error(stop);
      return;
    }
    const attachments = attachmentPayload();
    const flatBcc = flattenRecipientsForSend(bccList);
    const bcc = [...new Set([...flatBcc.emails, ...flatBcc.bccEmails, ...flatTo.bccEmails, ...flatCc.bccEmails])];
    const localId = `local-${Date.now()}`;
    const entry: OutboxEntry = {
      status: "sending",
      mode: "forward",
      reply,
      subject: subjectDraft,
      toList,
      ccList,
      showCc,
      bccList,
      editRecipients,
      includeSignature,
      signatureHtml,
      fromAccount,
      // Taken now: `closeComposer` below empties the strip.
      attachments: readyAttachmentsForDraft(attachItems),
      forward: {
        quoteMessageId,
        includeFiles: forwardFiles,
        conversation: null,
        who: formatRecipientSummary(toList),
      },
      request: {
        account: fromAccount,
        to: flatTo.emails,
        cc: flatCc.emails.length ? flatCc.emails : undefined,
        bcc: bcc.length ? bcc : undefined,
        subject: outgoingSubject,
        body: replyText,
        html: bodyHasContent(reply) ? bodyToEmailHtml(reply) : undefined,
        includeSignature,
        signatureHtml: signatureHtml ?? undefined,
        attachments: attachments.length ? attachments : undefined,
        // The message, and the conversation before it newest first: see
        // forward-payload.ts.
        forward: forwardPayload({ source: forwardSource, thread, olderParts }),
        sendAt,
      },
    };
    /* Send later: the notice, and the row that shows while it waits. A
       forward starts a conversation of its own, so the row has no thread. */
    const later = sendAt
      ? {
          notice: await sendLaterNotice(fromAccount, formatSnoozeWakeLabel(sendAt)),
          pending: {
            sendAt,
            account: fromAccount,
            threadId: "",
            toName: flatTo.emails[0] ?? "",
            subject: outgoingSubject,
            bodyText: replyText,
            to: flatTo.emails,
            cc: flatCc.emails,
            status: "waiting" as const,
          },
        }
      : null;
    // No bubble. The count and Undo: see send-launch.ts.
    deliver({ account, threadId, localId, entry, bubble: null,
      // An edit of a scheduled reply that became a forward: still the edit.
      quoteMessageId, original: replacesRef.current, later });
  }, [thread,
    forwardSource,
    forwardFiles,
    olderParts,
    toList,
    ccList,
    bccList,
    showCc,
    editRecipients,
    // Not `forwardSubject`. The send reads the subject that the writer set,
    // and a list without it sent the subject of an earlier render.
    outgoingSubject,
    // And the box it was typed in, which Undo puts back.
    subjectDraft,
    quoteMessageId,
    sending,
    fromAccount,
    reply,
    replyText,
    includeSignature,
    signatureHtml,
    attachmentsReady,
    attachmentPayload,
    // The strip's files, which the outbox entry carries for Undo.
    attachItems,
    account,
    threadId,
    deliver]);
  /** Gmail-style quick reaction: replies with just the emoji (+ quoted history). */
  const sendQuickReply = React.useCallback(
    async (emoji: string, quoteOverride?: ReactionQuote) => {
      if (!thread || sending) return;
      const quoted = quoteOverride ?? quotePayload;
      /**
       * The emoji, and a line of what it answers.
       *
       * Mail cannot attach a reaction to a message the way a messaging app
       * does, so it goes as another message — and the emoji on its own
       * arrives with nothing to say which message it was for. The context
       * travels inside the body instead of as the quoted history below it:
       * one line is the point, and a chat-style thread leaves the history off
       * anyway. See `lib/mail/reaction-message`.
       */
      const reaction = reactionMessage(emoji, quoted);
      const emojiHtml = reaction.html;
      // A reaction never carries the whole conversation under it. It carries
      // the one line it is about.
      const noQuote = true;
      const localId = `local-${Date.now()}`;
      const rfcMessageId = newRfcMessageId(account);
      const entry: OutboxEntry = {
        status: "sending",
        mode: "reply",
        reply: emojiHtml,
        // A reaction is never under a subject of its own.
        subject: "",
        toList: recipientsFromEmails(thread.reply.to),
        ccList: [],
        showCc: false,
        editRecipients: false,
        includeSignature: false,
        fromAccount: account,
        request: {
          account,
          to: thread.reply.to,
          subject: replySubject,
          body: reaction.text,
          html: emojiHtml,
          includeSignature: false,
          threadId,
          inReplyTo: thread.reply.inReplyTo,
          references: thread.reply.references,
          rfcMessageId,
          noQuote: noQuote || undefined,
          messageCount:
            olderParts.reduce((n, p) => n + p.messages.length, 0) +
            thread.messages.length,
        },
      };
      setOutbox((prev) => ({ ...prev, [localId]: entry }));
      setThread((current) =>
        current
          ? {
              ...current,
              messages: [
                ...current.messages,
                {
                  id: localId,
                  rfcMessageId,
                  fromName: "You",
                  fromEmail: account,
                  toEmails: thread.reply.to,
                  ccEmails: [],
                  sentAt: new Date().toISOString(),
                  // The bubble that appears before the provider's copy
                  // lands shows exactly what went out.
                  bodyText: reaction.text,
                  bodyHtml: reaction.html,
                  own: true,
                },
              ],
            }
          : current
      );
      await dispatchOutboxSend(localId, entry);
    },
    [thread,
      sending,
      account,
      threadId,
      quotePayload,
      olderParts,
      dispatchOutboxSend,
      replySubject,
      setThread, setOutbox]
  );
  /** Another thread: no send of the last one waits in this pane. */
  const resetOutbox = React.useCallback(() => {
    setOutbox({});
    setConfirmingIds(new Set());
  }, [setConfirmingIds, setOutbox]);
  /** Drop outbox rows once the provider message replaced the local-* bubble. */
  const dropSettledOutboxRows = React.useCallback(
    (loaded: MailThreadDetail) => {
      const ids = new Set(loaded.messages.map((m) => m.id));
      setOutbox((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of Object.keys(next)) {
          if (!ids.has(id)) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [setOutbox]
  );
  return { dropSettledOutboxRows, resetOutbox, sendForward, sendQuickReply };
}
