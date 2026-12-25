"use client";

import * as React from "react";
import type { OutboxStatus } from "@/components/mail/MailBubble";
import { isPendingLocalMessage } from "@/lib/mail/local-message";
import { normalizeRfcMessageId } from "@/lib/mail/rfc-message-id";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import { type MailRecipient } from "@/lib/mail/contact-list-types";
import { signalPopoutSend } from "@/lib/mail/popout";
import type { MailMessage, MailScheduledMessage, MailThreadDetail } from "@/lib/mail/types";
import type { DraftAttachmentSnapshot } from "@/lib/mail/local-drafts";
import { sanitizeEmailHtml, stripQuotedHtml } from "@/lib/mail/email-html";
import { replyHistoryEntry } from "@/lib/mail/reply-history";
import { restoreAnchorsForEditing } from "@/lib/mail/soften-anchors";

/** A loaded message of the thread by its id: older parts first, then the newest page. */
export function findLoadedMessage(
  thread: MailThreadDetail | null | undefined,
  olderParts: { messages: MailMessage[] }[],
  id: string
): MailMessage | undefined {
  return [...olderParts.flatMap((p) => p.messages), ...(thread?.messages ?? [])].find((m) => m.id === id);
}

/** What the composer at the bottom of a thread is currently writing. */
export type ComposerMode = "reply" | "replyAll" | "forward";

/**
 * What makes a message the same message across two pages.
 *
 * The provider's item id is not it. Cc'd to yourself, Exchange holds two
 * items with one Message-ID, and the server folds them — but the two are
 * seconds apart, so a page boundary can fall between them and hand the
 * second one back on the next page as something new. The id it shares with
 * its twin is the one to compare.
 */
export function messageKey(m: { id: string; rfcMessageId?: string }): string {
  return m.rfcMessageId?.trim().toLowerCase() || m.id;
}

export function messageKeys(
  messages: { id: string; rfcMessageId?: string }[]
): Set<string> {
  return new Set(messages.map(messageKey));
}

/** Where the composer stops being a card and becomes the whole pane. */

export type OutboxEntry = {
  status: OutboxStatus;
  /** Persistent SQLite outbox row id once enqueued, if backed by the local outbox. */
  outboxId?: number;
  /** Last error reported by the worker or server. */
  error?: string;
  mode: ComposerMode;
  reply: string;
  /** The subject the writer set, if they set one. Empty means the thread's. */
  subject: string;
  /**
   * Under a name of its own, so it is not part of the thread it answers.
   *
   * No bubble is put in that thread for it, and it is said in a toast
   * instead — the message is on its way to a conversation of its own.
   */
  startsNewThread?: boolean;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  showCc: boolean;
  /** Blind copies, so that Undo can put them back. */
  bccList?: MailRecipient[];
  editRecipients: boolean;
  includeSignature: boolean;
  /** The message's own copy of the signature, so that Undo puts it back. */
  signatureHtml?: string | null;
  fromAccount: string;
  /**
   * The files that were in the strip, so that Undo can put them back.
   *
   * Not the same as `request.attachments`. That one is what goes to the
   * provider. This one is what the strip shows, and Send empties the strip
   * with the composer. A reaction has no files and leaves this out.
   */
  attachments?: DraftAttachmentSnapshot[];
  /**
   * Set for a forward only: what Undo needs beyond the composer's own fields.
   *
   * A forward waits out the same count as a reply. It has no bubble in the
   * thread, because it goes to somebody else, so a toast says that it went.
   * The two boxes under the composer are not part of the composer's state,
   * and Send resets them, so they travel here.
   */
  forward?: {
    /** The message that was picked to forward. Null: the newest one. */
    quoteMessageId: string | null;
    /** The "include its files" box. */
    includeFiles: boolean;
    /** The "whole conversation" box: the fetched thread, or null for off. */
    conversation: MailMessage[] | null;
    /** The recipients as the toast names them. */
    who: string;
  };
  /** POST /api/mail/send body (minus account-specific bits filled at send time). */
  request: {
    account: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    body: string;
    html?: string;
    includeSignature: boolean;
    /** The copy of the signature, when the writer changed it. */
    signatureHtml?: string;
    threadId?: string;
    inReplyTo?: string;
    references?: string;
    /** Stable RFC Message-ID chosen once at Send time, reused across retries. */
    rfcMessageId?: string;
    discardProviderDraft?: string;
    /** The thread's history, rebuilt by the composer. */
    appendix?: { text: string; html: string };
    /** The one message that a forward carries. Left out for a whole conversation. */
    forward?: {
      fromName: string;
      fromEmail: string;
      date: string;
      subject: string;
      to: string[];
      text: string;
      html?: string;
    };
    noQuote?: boolean;
    messageCount?: number;
    /**
     * After the send, the team layer updates its records. The send route
     * reads this field by name, so the name stays as it is.
     */
    updateCrmNotes?: boolean;
    attachments?: {
      filename: string;
      mimeType: string;
      contentBase64: string;
    }[];
    /**
     * Hold until this time (ISO 8601). Outlook only.
     *
     * A scheduled reply never reaches the outbox — nothing is in flight to
     * retry or to paint ahead of — so this is only ever set on the body that
     * goes straight out.
     */
    sendAt?: string;
  };
};
/**
 * After send, providers can take a moment to index the message into the
 * conversation. Refetch with backoff and keep any optimistic bubble until
 * a real copy shows up (see mergeNewestThreadPage).
 */
export function scheduleThreadRefetchAfterSend(
  account: string,
  threadId: string,
  setThread: React.Dispatch<React.SetStateAction<MailThreadDetail | null>>
): void {
  /*
    Tell the other windows first. The pop-out chat on this thread polls on
    a slow clock, and a reply sent from the reader took until that clock's
    next tick to appear in it — the same signal the pop-out already sends
    the reader, made mutual.
  */
  signalPopoutSend(account, threadId);
  const delaysMs = [800, 2000, 4500, 9000];
  void (async () => {
    for (const delayMs of delaysMs) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, delayMs);
      });
      try {
        const params = new URLSearchParams({ account, id: threadId });
        const json = await apiJson<{ thread: MailThreadDetail }>(
          `/api/mail/thread?${params.toString()}`
        );
        let stillHasLocal = false;
        setThread((current) => {
          if (!current) return json.thread;
          const merged = mergeNewestThreadPage(current, json.thread);
          stillHasLocal = merged.messages.some((m) =>
            isPendingLocalMessage(m.id)
          );
          return merged;
        });
        if (!stillHasLocal) return;
      } catch {
        /* keep optimistic bubble; try again */
      }
    }
  })();
}


/**
 * Normalized RFC Message-IDs of outbox sends that the server permanently refused.
 * Unconfirmed mid-flight drops and retriable sends are excluded so IMAP or Sent
 * verification can still settle them as sent.
 */
export function collectRefusedOutboxRfcIds(
  outbox: Record<string, Pick<OutboxEntry, "status"> & { request: { rfcMessageId?: string } }>,
  threadOutbox: Pick<MailScheduledMessage, "status" | "missed" | "rfcMessageId">[]
): Set<string> {
  const refused = new Set<string>();
  for (const entry of Object.values(outbox)) {
    if (entry.status !== "failed") continue;
    const rfc = normalizeRfcMessageId(entry.request.rfcMessageId);
    if (rfc) refused.add(rfc);
  }
  for (const item of threadOutbox) {
    if (item.status !== "failed" || item.missed) continue;
    const rfc = normalizeRfcMessageId(item.rfcMessageId);
    if (rfc) refused.add(rfc);
  }
  return refused;
}

/**
 * Hide synced server copies whose RFC Message-ID matches a permanently refused
 * outbox row, so a provider copy saved alongside an SMTP 5xx refusal does not
 * replace the failed bubble with a solid Sent bubble.
 */
export function filterRefusedPhantomMessages(
  messages: MailMessage[],
  refusedRfcIds: ReadonlySet<string>
): MailMessage[] {
  if (!refusedRfcIds.size) return messages;
  return messages.filter((m) => {
    if (isPendingLocalMessage(m.id)) return true;
    const rfc = normalizeRfcMessageId(m.rfcMessageId);
    return !rfc || !refusedRfcIds.has(rfc);
  });
}

/**
 * Persistent outbox rows to render in the thread pane.
 *
 * A row is hidden when an active in-memory bubble in `threadMessages` already
 * represents it, or (for non-refused rows) when a synced server copy with the
 * same RFC Message-ID is present. Permanently refused (`failed`) rows never
 * yield to a synced server copy with the same RFC Message-ID.
 */
export function visibleThreadOutboxItems(
  threadOutbox: MailScheduledMessage[],
  outbox: Record<string, OutboxEntry>,
  threadMessages: MailMessage[]
): MailScheduledMessage[] {
  const renderedIds = new Set(threadMessages.map((m) => m.id));
  return threadOutbox.filter((item) => {
    const numId = Number(item.id);
    const itemRfc = normalizeRfcMessageId(item.rfcMessageId);
    for (const [localId, entry] of Object.entries(outbox)) {
      if (!renderedIds.has(localId)) continue;
      if (Number.isFinite(numId) && entry.outboxId === numId) return false;
      if (itemRfc && normalizeRfcMessageId(entry.request.rfcMessageId) === itemRfc) {
        return false;
      }
    }
    const isRefused = item.status === "failed" && !item.missed;
    if (
      !isRefused &&
      itemRfc &&
      threadMessages.some(
        (msg) =>
          !isPendingLocalMessage(msg.id) &&
          normalizeRfcMessageId(msg.rfcMessageId) === itemRfc
      )
    ) {
      return false;
    }
    return true;
  });
}

/**
 * The conversation on the screen, after a read that found the same newest
 * message. It stays the same object, unless the started reply changed.
 *
 * A conversation with only a draft has no messages, so its reads always
 * agree on the newest one. A scheduled message that was made a draft again
 * opened as an empty page, because the read with its draft was thrown away
 * (2026-12-25).
 */
export function keepThreadWithDraftOf(current: MailThreadDetail, read: MailThreadDetail): MailThreadDetail {
  const had = current.providerDraft;
  const has = read.providerDraft;
  if (had?.ref === has?.ref && had?.updatedAt === has?.updatedAt) return current;
  return { ...current, providerDraft: has };
}

/** Merge a newest-page fetch into a thread that may already have older pages. */
export function mergeNewestThreadPage(
  current: MailThreadDetail,
  newest: MailThreadDetail,
  options?: { refusedRfcIds?: ReadonlySet<string> }
): MailThreadDetail {
  const newestMessages = options?.refusedRfcIds?.size
    ? filterRefusedPhantomMessages(newest.messages, options.refusedRfcIds)
    : newest.messages;
  const pageIds = new Set(newestMessages.map((m) => m.id));
  const pageOldestAt = Date.parse(newestMessages[0]?.sentAt ?? "");
  const older = current.messages.filter((m) => {
    if (pageIds.has(m.id)) return false;
    // Keep optimistic local-* bubbles until the provider returns a match.
    if (isPendingLocalMessage(m.id)) {
      const localRfc = normalizeRfcMessageId(m.rfcMessageId);
      if (localRfc && options?.refusedRfcIds?.has(localRfc)) return true;
      return !optimisticCoveredBy(m, newestMessages);
    }
    const at = Date.parse(m.sentAt ?? "");
    return Number.isFinite(pageOldestAt) && Number.isFinite(at)
      ? at < pageOldestAt
      : true;
  });
  // Locals that still aren't indexed belong after the server page (newest).
  const pendingLocal = older.filter((m) => isPendingLocalMessage(m.id));
  const olderHistory = older.filter((m) => !isPendingLocalMessage(m.id));
  return {
    ...newest,
    messages: [...olderHistory, ...newestMessages, ...pendingLocal],
    hasOlder: olderHistory.length ? current.hasOlder : newest.hasOlder,
  };
}


/**
 * True when a real (provider) message is the indexed copy of an optimistic
 * local-* bubble. Providers (especially Outlook and Exchange) can lag on
 * conversation queries right after send — we must not drop the bubble until then.
 *
 * Matches by RFC Message-ID first (no timestamp cutoff, so a message retried
 * after a long commute still deduplicates cleanly). Falls back to normalized
 * body lead with a wide forward window for providers like Outlook Graph that
 * rewrite Message-ID on send.
 */
export function optimisticCoveredBy(
  local: MailMessage,
  reals: MailMessage[]
): boolean {
  const localRfc = normalizeRfcMessageId(local.rfcMessageId);
  if (localRfc) {
    if (
      reals.some(
        (m) =>
          !isPendingLocalMessage(m.id) &&
          normalizeRfcMessageId(m.rfcMessageId) === localRfc
      )
    ) {
      return true;
    }
  }
  const localLead = optimisticBodyLead(local.bodyText);
  /*
    The words alone, when the bubble has them. A short reply with a
    signature did not match on the whole text: the bubble is the words and
    then the history, the sent copy is the words, the signature and then the
    history, and after a few words the two are different. The bubble then
    stayed next to the sent copy (reported 2026-11-18).
  */
  const ownLead = optimisticBodyLead(local.localOwnText ?? "");
  const localAt = Date.parse(local.sentAt ?? "") || 0;
  return reals.some((m) => {
    if (!m.own || isPendingLocalMessage(m.id)) return false;
    const at = Date.parse(m.sentAt ?? "") || 0;
    // Allow minor clock skew before localAt (2 min) and up to 24h after
    // localAt (covers offline commutes / retries without falsely matching
    // an older identical short reply).
    if (localAt && at && (at < localAt - 2 * 60 * 1000 || at > localAt + 24 * 60 * 60 * 1000)) {
      return false;
    }
    const lead = optimisticBodyLead(m.bodyText);
    if (ownLead && lead.startsWith(ownLead)) return true;
    if (!localLead) return Math.abs(at - localAt) < 2 * 60 * 1000;
    const n = Math.min(40, localLead.length, lead.length || 40);
    if (n <= 0) return Math.abs(at - localAt) < 2 * 60 * 1000;
    return (
      lead.slice(0, n) === localLead.slice(0, n) ||
      lead.includes(localLead.slice(0, Math.min(30, localLead.length))) ||
      localLead.includes(lead.slice(0, Math.min(30, lead.length)))
    );
  });
}

/** Normalize body text for matching optimistic bubbles to provider copies. */
function optimisticBodyLead(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 120).toLowerCase();
}

/**
 * Every message of a provider thread, oldest first.
 *
 * The thread API answers a window — up to a hundred messages — so this asks
 * for the oldest window and then each one after it until the provider says
 * there is nothing newer. Local pending sends are left out: they are not in
 * the thread yet, and a forward should carry what was sent.
 */
export async function loadWholeThread(
  account: string,
  threadId: string
): Promise<MailMessage[]> {
  const out: MailMessage[] = [];
  let after: string | null = null;
  // Twenty pages is two thousand messages. A thread past that is not one
  // anybody forwards whole; the cap is there so a provider that always says
  // "newer" cannot keep this going for ever.
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({
      account,
      id: threadId,
      markRead: "0",
      limit: "100",
    });
    if (after) params.set("after", after);
    else params.set("oldest", "1");
    const json = await apiJson<{ thread: MailThreadDetail }>(
      `/api/mail/thread?${params.toString()}`
    );
    const got = json.thread.messages.filter(
      (m) => !isPendingLocalMessage(m.id)
    );
    out.push(...got);
    const last = json.thread.messages[json.thread.messages.length - 1];
    if (!json.thread.hasNewer || !last) break;
    after = last.id;
  }
  return out;
}

/**
 * The message's own words, shaped for the rebuilt history.
 *
 * Each entry goes in stripped of its own quoted tail: quoting bodies
 * whole would nest every mail's tail inside the new one and send the
 * thread many times over. A message that is nothing but a quote falls
 * back to its full text rather than vanishing.
 */
export function historyEntryOf(
  m: MailMessage,
  /**
   * Keep the pictures in its text, as `data:`; the send makes them parts.
   * For a forward, which shows them. A reply's history goes without: what
   * it quotes is what those people have already.
   */
  withPictures = false
) {
  let html: string | undefined;
  if (m.bodyHtml) {
    const safe = sanitizeEmailHtml(m.bodyHtml, withPictures ? m.inlineImages : undefined);
    const split = stripQuotedHtml(safe);
    // The same put-back as a copied message needs. This tail is quoted
    // into a mail that goes out, where a span carrying an address is a
    // dead link at the other end — nobody there has our click bridge.
    html = restoreAnchorsForEditing(
      split.hadQuote && split.html.trim() ? split.html : safe
    );
  }
  return replyHistoryEntry(m, html);
}
