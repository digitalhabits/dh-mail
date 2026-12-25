/**
 * Edit on a scheduled message, and what Unschedule shares with it: a held
 * message as a draft on this computer. Also which scheduled message opens
 * after one is deleted. Delete and Unschedule themselves, with their Undo,
 * are in components/mail/scheduled-undo.ts.
 */

import { toast } from "sonner";

import type { MailComposeSlice } from "@/components/mail/mail-page-slices";
import { plainTextToEditorHtml } from "@/lib/client-email-html";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import { recipientsFromEmails } from "@/lib/mail/contact-list-types";
import { dropOwnInkForEditing, dropRemoteImagesForEditing } from "@/lib/mail/editor-html";
import { mailSay } from "@/lib/mail/i18n-strings";
import type { OutboxAttachment } from "@/lib/mail/inbox";
import {
  listMailDrafts,
  newComposeDraftKey,
  saveComposeDraft,
  type ComposeMailDraft,
  type DraftAttachmentSnapshot,
} from "@/lib/mail/local-drafts";
import { baseSubject, hasReplyMark } from "@/lib/mail/reply-subject";
import type { ComposerPatch } from "@/lib/mail/thread-composer-state";
import type { MailScheduledMessage } from "@/lib/mail/types";

/** A held message as a new-message draft on this computer: for Edit and Unschedule. */
export function draftFromHeld(
  held: MailScheduledMessage,
  key: string,
  attachments: DraftAttachmentSnapshot[] = []
): Omit<ComposeMailDraft, "updatedAt"> {
  const asRecipients = (list: string[]) => list.map((email) => ({ kind: "email" as const, email }));
  return {
    key,
    kind: "compose",
    from: held.account,
    subject: held.subject,
    body: held.bodyHtml
      ? dropOwnInkForEditing(dropRemoteImagesForEditing(held.bodyHtml))
      : plainTextToEditorHtml(held.bodyText),
    toList: asRecipients(held.to),
    ccList: asRecipients(held.cc),
    bccList: asRecipients(held.bcc ?? []),
    showCc: held.cc.length > 0,
    showBcc: Boolean(held.bcc?.length),
    attachments,
    // A draft's words were kept without the signature, which goes on at the
    // send. An outbox message's words carry it already.
    includeSignature: !held.signed,
  };
}

/**
 * The subject a held message must keep in the thread composer, or "" when
 * it is the thread's own.
 *
 * The composer names a reply after the thread, with "Re:" before it. A new
 * message that is scheduled is a conversation of its own, so its edit went
 * out as "Re: Plan", an answer to a message that nobody got. A forward, and
 * a reply that was given a new subject, lost theirs too.
 */
export function ownSubjectOf(held: string, thread: string | undefined): string {
  const subject = held.trim();
  if (!subject || thread === undefined) return "";
  return hasReplyMark(subject) && baseSubject(subject) === baseSubject(thread) ? "" : subject;
}

/**
 * A held or outbox reply back in the thread composer.
 *
 * Opening the composer must populate its recipients: `initialComposerState`
 * starts with an empty `toList`, so omitting `toList` leaves the Send button
 * disabled and Send later silent.
 */
export function threadReplyPatchFromHeld(
  held: MailScheduledMessage,
  options: {
    account: string;
    /** The subject of the thread that the composer is in. */
    threadSubject?: string;
    threadReply?: { to: string[]; cc: string[] } | null;
    defaultIncludeSignature: boolean;
    html?: string | null;
    text?: string;
    cc?: string[];
    bcc?: string[];
  }
): ComposerPatch {
  const to = held.to.length ? held.to : (options.threadReply?.to ?? []);
  const cc = options.cc?.length
    ? options.cc
    : held.cc.length
      ? held.cc
      : held.to.length
        ? []
        : (options.threadReply?.cc ?? []);
  const bcc = options.bcc?.length ? options.bcc : (held.bcc ?? []);
  const html = options.html !== undefined ? options.html : held.bodyHtml;
  const text = options.text !== undefined ? options.text : held.bodyText;
  const subject = ownSubjectOf(held.subject, options.threadSubject);
  return {
    mode: "reply",
    subjectDraft: subject,
    subjectOpen: Boolean(subject),
    fromAccount: held.account || options.account,
    toList: recipientsFromEmails(to),
    ccList: recipientsFromEmails(cc),
    showCc: cc.length > 0,
    bccList: recipientsFromEmails(bcc),
    showBcc: bcc.length > 0,
    editRecipients: false,
    includeSignature: held.signed ? false : options.defaultIncludeSignature,
    signatureHtml: null,
    showPreview: false,
    updateRecordsAfterSend: false,
    quoteMessageId: null,
    reply: html
      ? dropOwnInkForEditing(dropRemoteImagesForEditing(html))
      : plainTextToEditorHtml(text),
  };
}

/** A file of an outbox message, as a draft keeps it. */
export function asSnapshot(file: OutboxAttachment): DraftAttachmentSnapshot {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${file.filename}`,
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.size,
    progress: null,
    contentBase64: file.contentBase64,
  };
}

/**
 * A scheduled message's files, and its words with their pictures. Throws
 * when they cannot be read: an edit without them would send without them,
 * and the original goes away when the edit is sent.
 */
export async function filesForEdit(
  held: MailScheduledMessage
): Promise<{ attachments: OutboxAttachment[]; html?: string | null }> {
  const said = await apiJson<{ attachments?: OutboxAttachment[]; html?: string | null }>("/api/mail/scheduled", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: held.account, id: held.id, action: "files" }),
  }).catch((err) => {
    console.warn("[mail] the files of a scheduled message could not be read:", err);
    throw new Error(mailSay("scheduledFilesNotLoaded"));
  });
  return { attachments: said.attachments ?? [], html: said.html };
}

/** The draft key of an edit of this message already under way, if one is. */
async function editUnderWay(held: MailScheduledMessage): Promise<string | null> {
  const drafts = await listMailDrafts().catch(() => []);
  const account = held.account.trim().toLowerCase();
  const found = drafts.find(
    (d) =>
      d.kind === "compose" &&
      d.replacesScheduled?.id === held.id &&
      d.replacesScheduled.account.trim().toLowerCase() === account
  );
  return found?.key ?? null;
}

/**
 * Edit: the scheduled message in a composer, with its time on Send. It
 * goes on as scheduled until Send is pressed (lib/mail/scheduled-replace).
 * There is one edit per message: Edit again opens the same one, with the
 * changes made so far. It comes with its files. When they cannot be read,
 * it says so and no composer opens.
 */
export async function editHeldInComposer(
  startCompose: MailComposeSlice["startCompose"],
  held: MailScheduledMessage
): Promise<void> {
  let key: string;
  try {
    key = (await editUnderWay(held)) ?? (await newEditDraft(held));
  } catch (err) {
    toast.error(err instanceof Error ? err.message : mailSay("scheduledFilesNotLoaded"));
    return;
  }
  startCompose({ to: [], subject: "", continuedFromLabel: "", draftKey: key });
}

async function newEditDraft(held: MailScheduledMessage): Promise<string> {
  const key = newComposeDraftKey();
  const { attachments, html } = await filesForEdit(held);
  const files = attachments.map(asSnapshot);
  const words = html ? { ...held, bodyHtml: html } : held;
  await saveComposeDraft({
    ...draftFromHeld(words, key, files),
    replacesScheduled: { account: held.account, id: held.id, sendAt: held.sendAt },
  });
  return key;
}

/**
 * Which scheduled message opens after one is deleted: the next in the list,
 * or else the one before it. None when it was the last, and the reader is
 * then empty. A row still in its seconds of Undo is not one to open.
 */
export function nextHeldAfterDelete(
  list: readonly MailScheduledMessage[],
  deleted: { account: string; id: string },
  isPending: (id: string) => boolean = () => false
): MailScheduledMessage | null {
  const rows = list.filter((m) => !isPending(m.id));
  const at = rows.findIndex((m) => m.id === deleted.id && m.account === deleted.account);
  if (at < 0) return null;
  return rows[at + 1] ?? rows[at - 1] ?? null;
}
