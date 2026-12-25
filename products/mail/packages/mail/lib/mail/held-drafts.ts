/*
 * The drafts that are scheduled messages, not started replies.
 *
 * Outlook keeps a message for a later time in its own Drafts folder. A
 * message that this computer sends later (Gmail, Exchange) waits there too.
 * Both look like a draft of the reader's. When one was taken for a started
 * reply, its words filled the reply box of its conversation, and Discard
 * there deleted the scheduled message (2026-12-25).
 */

import "server-only";

import { getGmailDraftMessageId } from "@/lib/gmail/api";
import { accessTokenFor } from "@/lib/mail/mail-gmail-token";
import { outlookAccessTokenFor } from "@/lib/mail/outlook-token";
import { resolveMailProvider } from "@/lib/mail/providers";
import { draftsWaitingToGo } from "@/lib/mail/scheduled-drafts";
import { listOutlookScheduledMessages } from "@/lib/outlook/send";

/**
 * The message ids of a mailbox's drafts that wait for their time: in one
 * conversation, or in all. Throws when the server could not say.
 */
export async function heldDraftIds(account: string, threadId?: string): Promise<Set<string>> {
  const provider = await resolveMailProvider(account);
  if (provider === "outlook") {
    const held = await listOutlookScheduledMessages(await outlookAccessTokenFor(account), threadId);
    return new Set(held.map(({ message }) => message.id));
  }
  // A new message has no conversation in its row, so it is always looked at.
  const rows = (await draftsWaitingToGo(account)).filter((r) => !threadId || !r.threadId || r.threadId === threadId);
  if (!rows.length) return new Set();
  if (provider === "exchange") return new Set(rows.map((r) => r.draftId));
  // Gmail's row has the id of the draft, and a conversation has message ids.
  const token = await accessTokenFor(account);
  const ids = await Promise.all(rows.map((r) => getGmailDraftMessageId(token, r.draftId)));
  return new Set(ids.filter((id): id is string => Boolean(id)));
}

/**
 * The drafts of a conversation that are started replies. None when it is
 * not known which are scheduled: an empty box loses nothing, because the
 * draft stays in Drafts. A scheduled message in the box can be discarded.
 */
export async function startedReplies<T extends { id: string }>(
  account: string,
  threadId: string,
  drafts: T[]
): Promise<T[]> {
  if (!drafts.length) return drafts;
  try {
    const held = await heldDraftIds(account, threadId);
    return drafts.filter((d) => !held.has(d.id));
  } catch (err) {
    console.warn("[mail] could not tell which drafts are scheduled:", err);
    return [];
  }
}
