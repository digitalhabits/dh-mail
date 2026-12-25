/*
 * The files of a scheduled message, and its words with their pictures, for
 * Edit. Nothing is changed: the message stays scheduled.
 *
 * Edit takes the original away when the new one is sent. So a file that is
 * not read here is a file that is lost, and every fault is thrown.
 */

import "server-only";

import { base64ToBytes, bytesToBase64 } from "@/lib/base64";
import { extractAttachments, extractBodyHtml, getMessageFull, getGmailDraftMessageId } from "@/lib/gmail/api";
import { fetchExchangeSource } from "@/lib/mail/exchange-native";
import { fetchMailAttachment } from "@/lib/mail/inbox-attachments";
import type { OutboxAttachment } from "@/lib/mail/inbox-send";
import { putPicturesBack } from "@/lib/mail/inline-images";
import { IMAP_ATTACHMENT_PREFIX } from "@/lib/mail/local-thread";
import { accessTokenFor } from "@/lib/mail/mail-gmail-token";
import { mailSay } from "@/lib/mail/i18n-strings";
import { outlookAccessTokenFor } from "@/lib/mail/outlook-token";
import { resolveMailProvider } from "@/lib/mail/providers";
import { isScheduledDraftId, scheduledDraftRow } from "@/lib/mail/scheduled-drafts";
import { mailStore } from "@/lib/mail/store";
import { getOutlookMessageFull } from "@/lib/outlook/api";
import { listOutlookAttachmentMeta, outlookPicturesAndFiles } from "@/lib/outlook/attachments";
import { PlanError } from "@/lib/plan/errors";

/** `html` is given only when the list's own words lack their pictures. */
export type ScheduledFiles = { attachments: OutboxAttachment[]; html?: string | null };

type FileMeta = { attachmentId: string; filename: string; mimeType: string };

async function withBytes(account: string, messageId: string, files: FileMeta[]): Promise<OutboxAttachment[]> {
  return Promise.all(
    files.map(async (file) => {
      const { bytes } = await fetchMailAttachment({ account, messageId, attachmentId: file.attachmentId });
      return { filename: file.filename, mimeType: file.mimeType, size: bytes.length, contentBase64: bytesToBase64(bytes) };
    })
  );
}

async function outlookFiles(account: string, messageId: string): Promise<ScheduledFiles> {
  const token = await outlookAccessTokenFor(account);
  const [message, meta] = await Promise.all([
    getOutlookMessageFull(token, messageId),
    listOutlookAttachmentMeta(token, messageId),
  ]);
  const html = message.body?.contentType?.toLowerCase() === "html" ? message.body.content : undefined;
  // A picture that is not placed in the words is among the files.
  const { inlineImages, files } = await outlookPicturesAndFiles(token, messageId, html, meta);
  return {
    attachments: await withBytes(
      account,
      messageId,
      files.map((f) => ({
        attachmentId: f.id,
        filename: f.name || "attachment",
        mimeType: f.contentType || "application/octet-stream",
      }))
    ),
    html: html ? putPicturesBack(html, inlineImages) : null,
  };
}

async function gmailFiles(account: string, draftId: string): Promise<ScheduledFiles> {
  const token = await accessTokenFor(account);
  const messageId = await getGmailDraftMessageId(token, draftId);
  if (!messageId) throw new PlanError(mailSay("scheduledFilesNotLoaded"), 404);
  const message = await getMessageFull(token, messageId);
  return { attachments: await withBytes(account, messageId, extractAttachments(message, extractBodyHtml(message))) };
}

/** The item's row in the copy, with its body. Null when the copy lacks it. */
async function exchangeRow(account: string, itemId: string) {
  const store = mailStore();
  const page = await store.messages.list({ accounts: [account], view: "drafts", limit: 100 });
  const thread = page.threads.find((t) => t.latest.messageId === itemId);
  const threadIds = thread ? [thread.threadId] : page.threads.map((t) => t.threadId);
  for (const threadId of threadIds) {
    const row = (await store.messages.thread(account, threadId)).find((r) => r.messageId === itemId);
    if (row) return row.body ? row : null;
  }
  return null;
}

async function exchangeFiles(account: string, itemId: string): Promise<ScheduledFiles> {
  const row = await exchangeRow(account, itemId);
  if (row?.body) {
    const files = ((row.body.attachments ?? []) as { section: string; filename?: string; mimeType: string }[]).map((a) => ({
      attachmentId: `${IMAP_ATTACHMENT_PREFIX}${a.section}`,
      filename: a.filename || "attachment",
      mimeType: a.mimeType,
    }));
    return { attachments: await withBytes(account, itemId, files) };
  }
  // Not in the copy yet. The message itself says if it has a file.
  const source = new TextDecoder().decode(base64ToBytes(await fetchExchangeSource(account, itemId)));
  if (/^content-disposition:\s*attachment/im.test(source)) throw new PlanError(mailSay("scheduledFilesNotLoaded"), 503);
  return { attachments: [] };
}

/** The files of a message that a mail server keeps. One in the outbox: `inbox-send.ts`. */
export async function serverHeldFiles(input: { account: string; id: string }): Promise<ScheduledFiles> {
  const account = input.account.trim().toLowerCase();
  if (isScheduledDraftId(input.id)) {
    const row = await scheduledDraftRow(account, input.id);
    if (!row) throw new PlanError(mailSay("scheduledFilesNotLoaded"), 404);
    return row.provider === "gmail" ? gmailFiles(account, row.draftId) : exchangeFiles(account, row.draftId);
  }
  return (await resolveMailProvider(account)) === "exchange"
    ? exchangeFiles(account, input.id)
    : outlookFiles(account, input.id);
}
