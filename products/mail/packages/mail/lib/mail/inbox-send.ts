/*
 * Sending: the MIME message, with a forward or a quote under it and its
 * files; scheduled messages held by the provider; and Outlook's own draft.
 *
 * Part of the inbox core; lib/mail/inbox.ts re-exports what the rest of the
 * app uses, so callers import from there.
 */

import { isGmailAppPasswordError } from "@/lib/mail/gmail-app-password";
import "server-only";

import { cancelExchangeHeld, deleteExchangeHeld, listExchangeHeld, sendExchangeHeldNow } from "@/lib/mail/exchange-send-later";
import { serverAndLocalLists } from "@/lib/mail/scheduled-lists";
import { exchangeSenderName, sendExchangeMessage } from "@/lib/mail/exchange-send";
import { discardExchangeDraft, discardOwnDraftCopiesInThread } from "@/lib/mail/exchange-drafts";
import { localStoreServes } from "@/lib/mail/local-store";
import {
  attachmentSummaries,
  flushExchangeOutbox,
  flushOutlookOutbox,
  isMissingTauriCommand,
  tryEnqueueProviderOutbox,
  type OutlookOutboxPayload,
} from "@/lib/mail/provider-outbox";
import {
  canScheduleFromDraft,
  cancelScheduledDraft,
  deleteScheduledDraft,
  isScheduledDraftId,
  listScheduledDrafts,
  rescheduleScheduledDraft,
  scheduleAsDraft,
  sendScheduledDraftNow,
  unscheduleScheduledDraft,
} from "@/lib/mail/scheduled-drafts";
import { serverHeldFiles, type ScheduledFiles } from "@/lib/mail/scheduled-files";
import { tauriInvoke } from "@/lib/mail/store/tauri";
import { sendRawMessage } from "@/lib/gmail/api";
import {
  isDhMailAccountEmail,
  type MailAccountScope,
} from "@/lib/mail/account-scope";
import { mailSay } from "@/lib/mail/i18n-strings";
import { extractInlineImages, picturesThatWouldBeLost } from "@/lib/mail/inline-images";
import { accessTokenFor } from "@/lib/mail/mail-gmail-token";
import { draftOutlookMailMessage, sendOutlookMailMessage, listScheduledOutlookMessages, cancelScheduledOutlookMessage, sendScheduledOutlookMessageNow, rescheduleScheduledOutlookMessage, unscheduleScheduledOutlookMessage } from "@/lib/mail/outlook-inbox";
import {
  listConnectedMailAccounts,
  resolveMailProvider,
} from "@/lib/mail/providers";
import type { MailScheduledMessage } from "@/lib/mail/types";
import { senderNameFor } from "@/lib/mail/sender-identity";
import {
  escapeHtml,
  signatureForSend,
  signatureHtml,
  signaturePlainText,
} from "@/lib/mail/signature-html";
import { formatFromHeader } from "@/lib/mail/sender-name";
import { outgoingSignature } from "@/lib/mail/outgoing-signature";
import { bodyWrapperStyle, getTextStyleDefault } from "@/lib/mail/text-style";
import { invalidateInboxCache } from "@/lib/mail/inbox-cache";
import { PlanError } from "@/lib/plan/errors";
import { utf8ToBase64 } from "@/lib/base64";
import { plainTextToEditorHtml } from "@/lib/client-email-html";
import { discardGmailDraft, discardOutlookDraft } from "@/lib/mail/inbox-drafts";
import { newRfcMessageId, translateGmailError } from "@/lib/mail/inbox-gmail-common";
import { outgoingHeaderLines } from "@/lib/mail/mime-header";
import { encodeQuotedPrintable } from "@/lib/mail/quoted-printable";
import {
  forwardLinkHeaders,
  forwardedHtml,
  forwardedPlainText,
  type ForwardedMessage,
} from "@/lib/mail/forwarded-message";

export type { ForwardedMessage };

function encodeSubject(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${utf8ToBase64(subject)}?=`;
}

function mimeBoundary(kind: "alt" | "rel" | "mix"): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  return `=_dh_${kind}_${Date.now().toString(36)}_${random}`;
}

/** Wrap already-encoded standard base64 at 76 chars (MIME). */
function wrapBase64(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  return clean.replace(/(.{76})/g, "$1\r\n");
}

function sanitizeMimeFilename(filename: string): string {
  return filename.replace(/[\r\n"\\]/g, "_").slice(0, 180) || "attachment";
}

/**
 * The type and disposition lines of a file or a picture, with its name.
 *
 * A header line is plain ASCII. A name with other letters ("Skærmbillede")
 * is written as RFC 2047 in the type and as RFC 2231 in the disposition,
 * which is how other mail apps write it, so no server has to guess.
 */
function partNameLines(mimeType: string, disposition: "inline" | "attachment", rawName: string): string[] {
  const name = sanitizeMimeFilename(rawName);
  if (/^[\x20-\x7e]*$/.test(name)) {
    return [
      `Content-Type: ${mimeType}; name="${name}"`,
      `Content-Disposition: ${disposition}; filename="${name}"`,
    ];
  }
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return [
    `Content-Type: ${mimeType};\r\n name="=?UTF-8?B?${utf8ToBase64(name)}?="`,
    `Content-Disposition: ${disposition};\r\n filename*=UTF-8''${encoded}`,
  ];
}

/** Gmail's practical raw-message size limit. */
export const MAIL_ATTACHMENT_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export type OutgoingAttachment = {
  filename: string;
  mimeType: string;
  /** Standard base64 (not base64url). */
  contentBase64: string;
  /**
   * Set when this is a picture written into the body rather than hung off
   * the end of it: the body refers to it as `cid:` this value, and it is
   * sent inside `multipart/related` instead of beside the message.
   */
  contentId?: string;
};

/** The message being replied to, quoted Gmail-style below the reply. */
export type QuotedMessage = {
  fromName: string;
  fromEmail: string;
  /** Display date of the original message. */
  date: string;
  text: string;
  /** Sanitized HTML of the original, so rich mail quotes with its layout. */
  html?: string;
};

function quotedPlainText(quote: QuotedMessage): string {
  const from = quote.fromName
    ? `${quote.fromName} <${quote.fromEmail}>`
    : quote.fromEmail;
  const quoted = quote.text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `On ${quote.date}, ${from} wrote:\n${quoted}`;
}

function quotedHtml(quote: QuotedMessage): string {
  const from = quote.fromName
    ? `${escapeHtml(quote.fromName)} &lt;${escapeHtml(quote.fromEmail)}&gt;`
    : escapeHtml(quote.fromEmail);
  const original =
    quote.html ||
    `<pre style="white-space:pre-wrap;font-family:Helvetica,Arial,sans-serif;font-size:12pt;margin:0">${escapeHtml(quote.text)}</pre>`;
  // class=gmail_quote so our own reader (and Gmail) can collapse the quote
  // behind the "…" pill the same way inbound replies do.
  return [
    '<div class="gmail_quote" style="margin-top:24px">',
    `<div class="gmail_attr" style="font-size:13px;color:#555">On ${escapeHtml(quote.date)}, ${from} wrote:</div>`,
    `<blockquote class="gmail_quote" style="margin:8px 0 0 0;padding-left:12px;border-left:2px solid #ddd">${original}</blockquote>`,
    "</div>",
  ].join("");
}

/**
 * The messages a provider is holding for this thread, and when each goes.
 *
 * Only Outlook and Exchange can send later. A Gmail message in the local outbox is on
 * its way now, and the thread already shows it as a bubble. Listed here
 * too, it showed a second time: an empty box with "Sends 12:16", Edit,
 * Send now and Cancel. The Outbox group at the top of the list still
 * shows it, through `listAllScheduledMailMessages`.
 */
export async function listScheduledMailMessages(input: {
  account: string;
  /** One conversation, or the whole mailbox when left out. */
  threadId?: string;
}): Promise<MailScheduledMessage[]> {
  const provider = await resolveMailProvider(input.account);
  // Exchange: what another client left held in Outbox (section 16.4), and
  // the drafts this computer sends later (docs/mail-send-later.md).
  if (provider === "exchange") {
    return exchangeScheduled(input.account, input.threadId);
  }
  // Gmail: the drafts this computer sends later, and, for one thread, the
  // outbox messages held in it for a later time. A message the outbox is
  // sending now is left out: the thread shows it already. One held for later
  // was left out too, so a scheduled reply could not be seen in its own
  // conversation (2026-10-31).
  if (provider !== "outlook") {
    const [drafts, held] = await Promise.all([
      listScheduledDrafts(input.account, input.threadId),
      input.threadId ? heldInOutbox(input.account) : Promise.resolve([]),
    ]);
    return [...drafts, ...heldForLaterIn(held, input.threadId ?? "", Date.now())];
  }
  return listScheduledOutlookMessages(input.account, input.threadId);
}

type OutboxWords = { text: string; html: string | null; cc: string[]; bcc?: string[] };

/** As the shell answers. An older one gives no `bcc` and nothing below it. */
type OutboxWordsAnswer = OutboxWords & {
  /** The signature is not in the words: it goes on at the send. */
  unsigned?: boolean;
  signatureHtml?: string | null;
  appendixHtml?: string | null;
};

/**
 * What a held message says, read from its source in the outbox.
 *
 * Without it, its page shows an empty bubble and no Edit, because the outbox
 * list carries no source. Null from a shell without the command.
 */
async function outboxWords(account: string, id: number): Promise<OutboxWords | null> {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  try {
    const words = (await invoke("mail_sync_outbox_words", { account, id })) as OutboxWordsAnswer | null;
    if (!words) return null;
    const { unsigned, signatureHtml: ownSignature, appendixHtml: below, ...rest } = words;
    if (!unsigned && !below) return rest;
    // Outlook: the signature and the quote go on at the send, so the source
    // has them apart. Together here, as a Gmail message is held, because
    // Edit puts neither of them on.
    const signature = await outgoingSignature({
      account,
      includeSignature: Boolean(unsigned),
      ...(typeof ownSignature === "string" ? { signatureHtml: ownSignature } : null),
    });
    if (!signature && !below) return rest;
    const written = words.html ?? plainTextToEditorHtml(words.text);
    return { ...rest, html: `${written}${signatureHtml(signature)}${below ?? ""}` };
  } catch {
    return null;
  }
}

/**
 * The outbox messages of one thread that wait for a later time, or that
 * missed theirs and wait for the person. Not one that goes within the next
 * half minute: that is a send with its Undo seconds, already in the thread.
 */
export function heldForLaterIn(
  held: MailScheduledMessage[],
  threadId: string,
  now: number
): MailScheduledMessage[] {
  return held.filter(
    (m) =>
      m.threadId === threadId &&
      (m.missed || (m.status === "waiting" && Date.parse(m.sendAt) > now + 30_000))
  );
}

/** True when `id` names a row in the local SQLite outbox table (numeric row id). */
function isLocalOutboxId(id: string): boolean {
  return /^\d+$/.test(id.trim());
}

/** Messages in this computer's persistent outbox for any provider. */
async function heldInOutbox(
  account: string,
  knownProvider?: "gmail" | "outlook" | "exchange"
): Promise<MailScheduledMessage[]> {
  const invoke = tauriInvoke();
  if (!invoke) return [];
  if (!(await localStoreServes(account))) return [];
  const provider = knownProvider ?? (await resolveMailProvider(account));
  const listCmd = provider === "gmail" ? "mail_sync_outbox" : "mail_outbox_list";
  let answer:
    | {
        id: number;
        threadId?: string | null;
        subject: string;
        to: string[];
        /** Everybody it goes to: To, Cc and Bcc. */
        recipients?: string[];
        sendAt: number;
        status?: "waiting" | "sending" | "stuck" | "unconfirmed" | "failed" | "late";
        lastError?: string | null;
        rfcMessageId?: string | null;
        attachments?: { filename: string; mimeType: string; size: number }[];
        bodyText?: string | null;
        bodyHtml?: string | null;
      }[]
    | null;
  try {
    answer = (await invoke(listCmd, { account })) as typeof answer;
  } catch (err) {
    if (isMissingTauriCommand(err)) return [];
    throw err;
  }
  // A shell without the command answers nothing, which is an empty outbox.
  const rows = Array.isArray(answer) ? answer : [];
  // Every row, whatever its state: a message on its way, waiting for
  // connection, unconfirmed, or given up are all the reader's to see.
  return Promise.all(
    rows.map(async (row) => {
      // The row keeps the words, but only To: its Cc and Bcc are in the source.
      const more = (row.recipients?.length ?? 0) > row.to.length;
      const words = row.bodyText != null && !more ? null : await outboxWords(account, row.id);
      const bodyText = row.bodyText ?? words?.text ?? "";
      const bodyHtml = row.bodyHtml ?? (row.bodyText == null ? words?.html : null) ?? undefined;
      return {
        id: String(row.id),
        sendAt: new Date(row.sendAt).toISOString(),
        account,
        threadId: row.threadId ?? "",
        toName: row.to[0] ?? "",
        subject: row.subject,
        bodyText,
        ...(bodyHtml ? { bodyHtml } : null),
        to: row.to,
        cc: words?.cc ?? [],
        ...(words?.bcc?.length ? { bcc: words.bcc } : null),
        signed: true,
        heldHere: true,
        // Late: past its hour, waiting for the person, as a scheduled draft's.
        status: row.status === "late" ? ("failed" as const) : (row.status ?? "waiting"),
        ...(row.status === "late" ? { missed: true } : null),
        ...(row.lastError ? { error: row.lastError } : null),
        ...(row.rfcMessageId ? { rfcMessageId: row.rfcMessageId } : null),
        ...(row.attachments?.length ? { attachments: row.attachments } : null),
      };
    })
  );
}

/**
 * Active (non-future-scheduled) outbox messages for one thread: messages
 * currently sending, waiting for connection, unconfirmed, or failed.
 */
export async function listThreadOutboxMessages(input: {
  account: string;
  threadId: string;
}): Promise<MailScheduledMessage[]> {
  const rows = await heldInOutbox(input.account);
  const now = Date.now();
  return rows.filter(
    (m) =>
      m.threadId === input.threadId &&
      !m.missed &&
      !(m.status === "waiting" && Date.parse(m.sendAt) > now + 30_000)
  );
}

/**
 * Words and files of a local outbox row so the reader can edit it back in
 * the composer.
 */
export async function readLocalOutboxForEdit(input: {
  account: string;
  id: string;
}): Promise<{
  text: string;
  html: string | null;
  cc: string[];
  bcc: string[];
  attachments: OutboxAttachment[];
} | null> {
  const invoke = tauriInvoke();
  if (!invoke || !isLocalOutboxId(input.id)) return null;
  const numId = Number(input.id);
  const [words, files] = await Promise.all([
    outboxWords(input.account, numId),
    invoke("mail_sync_outbox_attachments", { account: input.account, id: numId }).catch(() => null) as Promise<
      OutboxAttachment[] | null
    >,
  ]);
  if (!words && !files) return null;
  return {
    text: words?.text ?? "",
    html: words?.html ?? null,
    cc: words?.cc ?? [],
    bcc: words?.bcc ?? [],
    attachments: Array.isArray(files) ? files : [],
  };
}

/**
 * Everything being held, across every mailbox that can hold anything.
 *
 * For the group at the top of the list. Outlook holds messages on the
 * server. A Gmail mailbox with a local copy holds them in the outbox — a
 * message on its way, one waiting for its time, one the server refused —
 * and a Gmail mailbox without one holds nothing, which `heldInOutbox`
 * answers without a round trip.
 */
/**
 * How long one mailbox may take to list what it holds. The group waits for
 * every mailbox, so one that never answered (a mailbox waiting out a rate
 * limit, or one that must sign in again) kept the whole Outbox group from
 * showing.
 */
const HELD_LIST_WAIT_MS = 10_000;

function withinTime<T>(work: Promise<T>, ms: number, account: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${account} did not list its held mail in time`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * An Exchange mailbox's scheduled mail: what the server holds, and the
 * drafts this computer sends later. The second is given also when the
 * server does not answer (scheduled-lists.ts).
 */
function exchangeScheduled(account: string, threadId?: string): Promise<MailScheduledMessage[]> {
  return serverAndLocalLists(
    listExchangeHeld(account, threadId),
    listScheduledDrafts(account, threadId),
    HELD_LIST_WAIT_MS,
    (err) => console.warn("[mail] the server's held list did not load; this computer's scheduled drafts are still listed:", err)
  );
}

export async function listAllScheduledMailMessages(input: {
  clerkUserId: string;
  scope?: MailAccountScope;
}): Promise<MailScheduledMessage[]> {
  // Not filterAccountsForScope: that one drops hidden mailboxes, for the
  // inbox. A message can go from a hidden mailbox, so its held messages
  // are listed too, or one sent later from it could not be called back.
  // Only the app's own allow-list applies here.
  const scope = input.scope ?? "all";
  const accounts = (await listConnectedMailAccounts(input.clerkUserId)).filter(
    (a) => scope !== "personal" || isDhMailAccountEmail(a.email)
  );
  if (!accounts.length) return [];

  const pages = await Promise.all(
    accounts.map(async (a) => {
      try {
        const list =
          a.provider === "exchange"
            ? Promise.all([exchangeScheduled(a.email), heldInOutbox(a.email)]).then((p) => p.flat())
            : a.provider !== "outlook"
              ? Promise.all([heldInOutbox(a.email), listScheduledDrafts(a.email)]).then((p) => p.flat())
              : Promise.all([listScheduledOutlookMessages(a.email), heldInOutbox(a.email)]).then((p) => p.flat());
        return await withinTime(list, HELD_LIST_WAIT_MS, a.email);
      } catch (err) {
        // One mailbox refusing must not empty the group for the others.
        console.warn("[mail] could not list held messages:", err);
        return [];
      }
    })
  );
  return pages.flat().sort((a, b) => a.sendAt.localeCompare(b.sendAt));
}

/** Never send it. */
export async function cancelScheduledMailMessage(input: {
  account: string;
  id: string;
}): Promise<void> {
  if (isScheduledDraftId(input.id)) {
    await cancelScheduledDraft(input.account, input.id);
    invalidateInboxCache();
    return;
  }
  if (isLocalOutboxId(input.id)) {
    const invoke = tauriInvoke();
    if (!invoke) throw new PlanError("Only the Mail app holds this message", 400);
    await invoke("mail_sync_outbox_cancel", { account: input.account, id: Number(input.id) });
    invalidateInboxCache();
    return;
  }
  const provider = await resolveMailProvider(input.account);
  if (provider === "exchange") {
    await cancelExchangeHeld(input.account, input.id);
    invalidateInboxCache();
    return;
  }
  if (provider !== "outlook") {
    const invoke = tauriInvoke();
    if (!invoke) throw new PlanError("Only Outlook holds a message for a time", 400);
    await invoke("mail_sync_outbox_cancel", { account: input.account, id: Number(input.id) });
    invalidateInboxCache();
    return;
  }
  await cancelScheduledOutlookMessage(input.account, input.id);
  invalidateInboxCache();
}

/**
 * Delete: never send it, and keep nothing. This is Cancel for every kind
 * except two. A late scheduled draft also loses its draft. A message
 * held in an Exchange Outbox is moved to Drafts and then discarded.
 */
export async function deleteScheduledMailMessage(input: {
  account: string;
  id: string;
}): Promise<void> {
  if (isScheduledDraftId(input.id)) {
    await deleteScheduledDraft(input.account, input.id);
  } else if (isLocalOutboxId(input.id)) {
    await cancelScheduledMailMessage(input);
    return;
  } else if ((await resolveMailProvider(input.account)) === "exchange") {
    await deleteExchangeHeld(input.account, input.id);
  } else {
    await cancelScheduledMailMessage(input);
    return;
  }
  invalidateInboxCache();
}

/**
 * What Unschedule did. "server": the message is a draft in the mailbox's
 * own Drafts, with no time. "local": nothing is changed yet. The message
 * waits in this computer's outbox, and a draft is made from its words and
 * these files on this computer. Then Cancel takes it out of the outbox.
 * The draft comes first, so the message is never in neither place.
 */
export type UnscheduleResult =
  | { kept: "server" }
  | { kept: "local"; attachments: OutboxAttachment[]; html?: string | null };

export type OutboxAttachment = { filename: string; mimeType: string; size: number; contentBase64: string };

/** Unschedule: keep it as an ordinary draft, with no time. */
export async function unscheduleScheduledMailMessage(input: {
  account: string;
  id: string;
}): Promise<UnscheduleResult> {
  if (isScheduledDraftId(input.id)) {
    await unscheduleScheduledDraft(input.account, input.id);
    invalidateInboxCache();
    return { kept: "server" };
  }
  if (isLocalOutboxId(input.id)) {
    const invoke = tauriInvoke();
    if (!invoke) throw new PlanError("Only the Mail app holds this message", 400);
    const files = (await invoke("mail_sync_outbox_attachments", {
      account: input.account,
      id: Number(input.id),
    })) as OutboxAttachment[] | null;
    if (!files) throw new PlanError("This message is no longer waiting to be sent", 404);
    // The words with their pictures: the list has `cid:` where they stood.
    return { kept: "local", attachments: files, html: (await outboxWords(input.account, Number(input.id)))?.html };
  }
  const provider = await resolveMailProvider(input.account);
  if (provider === "exchange") {
    await cancelExchangeHeld(input.account, input.id);
    invalidateInboxCache();
    return { kept: "server" };
  }
  if (provider === "outlook") {
    await unscheduleScheduledOutlookMessage(input.account, input.id);
    invalidateInboxCache();
    return { kept: "server" };
  }
  const invoke = tauriInvoke();
  if (!invoke) throw new PlanError("Only the Mail app holds this message", 400);
  const files = (await invoke("mail_sync_outbox_attachments", {
    account: input.account,
    id: Number(input.id),
  })) as OutboxAttachment[] | null;
  // No source: the message has gone, or was taken out elsewhere.
  if (!files) throw new PlanError("This message is no longer waiting to be sent", 404);
  return { kept: "local", attachments: files, html: (await outboxWords(input.account, Number(input.id)))?.html };
}

/** The files of a scheduled message, and its words with their pictures, for Edit. Changes nothing. */
export async function scheduledMessageFiles(input: { account: string; id: string }): Promise<ScheduledFiles> {
  if (!isLocalOutboxId(input.id)) return serverHeldFiles(input);
  const result = await unscheduleScheduledMailMessage(input);
  return result.kept === "local" ? result : { attachments: [] };
}

/**
 * Give it another time: a draft this computer sends, or one Outlook holds
 * in Drafts. One held in an Exchange Outbox is changed with Edit.
 */
export async function rescheduleScheduledMailMessage(input: {
  account: string;
  id: string;
  sendAt: string;
}): Promise<void> {
  if (Date.parse(input.sendAt) <= Date.now()) throw new PlanError("That time has passed. Pick a later time.", 400);
  if (isScheduledDraftId(input.id)) {
    await rescheduleScheduledDraft(input.account, input.id, input.sendAt);
  } else if ((await resolveMailProvider(input.account)) === "outlook") {
    await rescheduleScheduledOutlookMessage(input.account, input.id, input.sendAt);
  } else {
    throw new PlanError("This message's time cannot be changed here. Use Edit.", 400);
  }
  invalidateInboxCache();
}

/** A row of the outbox: send it now, or look in Sent if it may have gone. */
async function sendOutboxRowNow(
  invoke: NonNullable<ReturnType<typeof tauriInvoke>>,
  row: { account: string; id: string }
): Promise<void> {
  try {
    await invoke("mail_sync_outbox_send_now", { account: row.account, id: Number(row.id) });
  } catch (err) {
    // The shell answers with words for the reader (sent_check.rs).
    throw typeof err === "string" ? new PlanError(err, 502) : err;
  }
}

/** Send it now instead of when it was set for. */
export async function sendScheduledMailMessageNow(input: {
  account: string;
  id: string;
}): Promise<void> {
  if (isScheduledDraftId(input.id)) {
    await sendScheduledDraftNow(input.account, input.id);
    invalidateInboxCache();
    return;
  }
  const provider = await resolveMailProvider(input.account);
  if (isLocalOutboxId(input.id)) {
    const invoke = tauriInvoke();
    if (!invoke) throw new PlanError("Only the Mail app holds this message", 400);
    await sendOutboxRowNow(invoke, input);
    if (provider === "exchange") void flushExchangeOutbox(input.account);
    else if (provider === "outlook") void flushOutlookOutbox(input.account);
    invalidateInboxCache();
    return;
  }
  if (provider === "exchange") {
    await sendExchangeHeldNow(input.account, input.id);
    invalidateInboxCache();
    return;
  }
  if (provider !== "outlook") {
    const invoke = tauriInvoke();
    if (!invoke) throw new PlanError("Only Outlook holds a message for a time", 400);
    await sendOutboxRowNow(invoke, input);
    invalidateInboxCache();
    return;
  }
  await sendScheduledOutlookMessageNow(input.account, input.id);
  invalidateInboxCache();
}

/**
 * What a message carries below its words: a forward, a quote, or the
 * history the composer rebuilt.
 */
type Appendix = {
  forward?: ForwardedMessage;
  quote?: QuotedMessage;
  appendix?: { text: string; html: string };
};

/** The appendix, as html. */
function appendixHtml(input: Appendix): string {
  if (input.forward) return forwardedHtml(input.forward);
  if (input.quote) return quotedHtml(input.quote);
  return input.appendix?.html ?? "";
}

/** The same, as plain text. */
function appendixText(input: Appendix): string {
  if (input.forward) return forwardedPlainText(input.forward);
  if (input.quote) return quotedPlainText(input.quote);
  return input.appendix?.text ?? "";
}

/**
 * The pictures of a message as parts of their own, and `cid:` where they
 * stood (see `extractInlineImages`). In the words, and in what stands below
 * them: a forward shows the pictures of the message it carries.
 */
function liftPictures<T extends Appendix & { html?: string; attachments?: OutgoingAttachment[] }>(input: T): T {
  const images: OutgoingAttachment[] = [];
  const lift = (html: string) => {
    const lifted = extractInlineImages(html);
    images.push(...lifted.images);
    return lifted.html;
  };
  const out = { ...input };
  if (input.html) out.html = lift(input.html);
  if (input.forward?.html) out.forward = { ...input.forward, html: lift(input.forward.html) };
  if (input.appendix?.html) out.appendix = { ...input.appendix, html: lift(input.appendix.html) };
  if (!images.length) return input;
  out.attachments = [...(input.attachments ?? []), ...images];
  return out;
}

/**
 * Refuse a message that would go without a picture or a file it shows.
 *
 * The last look before a provider gets the message, whoever asked for the
 * send. The composer looks first, while the message is still open
 * (send-check.ts). Only the writer's own words: a hole in a quoted message
 * was there when it came.
 */
function refuseLostParts(input: { html?: string; attachments?: OutgoingAttachment[] }): void {
  const files = input.attachments ?? [];
  const unread = files.find((a) => !a.contentBase64);
  if (unread) throw new PlanError(mailSay("fileNotReadNotSent", { name: unread.filename }), 400);
  const ids = files.flatMap((a) => (a.contentId ? [a.contentId] : []));
  if (picturesThatWouldBeLost(input.html ?? "", ids).length) {
    throw new PlanError(mailSay("pictureWouldBeLost"), 400);
  }
}

/**
 * Hand the message to Outlook, by leaving it in the mailbox as a draft.
 *
 * For the times the reader wants to finish a mail in Outlook itself. A file
 * handed to Outlook opens read-only — it previews a message rather than
 * composing one — so the draft is made where Outlook already looks: in the
 * mailbox. It appears in Drafts on the next sync, formatted, editable, and
 * in the conversation it answers.
 *
 * Outlook mailboxes only. Gmail has drafts too, but a draft in Gmail is not
 * a draft in Outlook, and offering this on an account Outlook does not hold
 * would promise something nothing can do.
 */
export async function draftMailInOutlook(input: {
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  html?: string;
  includeSignature?: boolean;
  /** This message's own copy of the signature. See `outgoingSignature`. */
  signatureHtml?: string;
  threadId?: string;
  forward?: ForwardedMessage;
  quote?: QuotedMessage;
  appendix?: { text: string; html: string };
  attachments?: OutgoingAttachment[];
}): Promise<{ id: string; webLink?: string }> {
  // Somebody, anywhere on the envelope. A course mail goes to two dozen
  // people in Bcc and to nobody in To, which is what Bcc is for — counting
  // only To refused exactly the message Bcc exists for.
  if (!input.to.length && !input.cc?.length && !input.bcc?.length) {
    throw new PlanError("Add at least one recipient", 400);
  }

  const provider = await resolveMailProvider(input.account);
  if (provider !== "outlook") {
    throw new PlanError(
      "Only an Outlook mailbox can hand a draft to Outlook.",
      400
    );
  }

  // The same lift a send does: the composer can only hold a picture as a
  // `data:` URI, and Outlook will not draw one.
  const lifted = liftPictures(input);
  refuseLostParts(lifted);
  const appendix = appendixHtml(lifted);

  return draftOutlookMailMessage({
    account: input.account,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    body: input.body,
    html: lifted.html,
    includeSignature: input.includeSignature,
    signatureHtml: input.signatureHtml,
    threadId: input.threadId,
    attachments: lifted.attachments,
    appendixHtml: appendix || undefined,
  });
}

/**
 * The Gmail message itself: the headers, then the words as text and (when
 * there is any) html, the pictures the body refers to, and the files.
 */
function gmailRawMessage({
  headers,
  plainBody,
  htmlBody,
  attachments,
}: {
  headers: string[];
  plainBody: string;
  /** The html part, whole; null sends text alone. */
  htmlBody: string | null;
  attachments: OutgoingAttachment[];
}): string {
  const buildAlternative = (): { headers: string[]; body: string } => {
    if (htmlBody !== null) {
      const boundary = mimeBoundary("alt");
      return {
        headers: [
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
        ],
        body: [
          `--${boundary}`,
          'Content-Type: text/plain; charset="UTF-8"',
          "Content-Transfer-Encoding: quoted-printable",
          "",
          encodeQuotedPrintable(plainBody),
          `--${boundary}`,
          'Content-Type: text/html; charset="UTF-8"',
          "Content-Transfer-Encoding: quoted-printable",
          "",
          encodeQuotedPrintable(htmlBody),
          `--${boundary}--`,
        ].join("\r\n"),
      };
    }
    return {
      headers: [
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: quoted-printable",
      ],
      body: encodeQuotedPrintable(plainBody),
    };
  };

  /*
   * The pictures written into the body, and the files hung off the end.
   *
   * They are not the same kind of part and cannot share a wrapper: a picture
   * the body refers to by `cid:` has to sit in `multipart/related` *with*
   * that body, or the client has nothing to resolve the reference against
   * and draws a broken image. A file beside the message sits in
   * `multipart/mixed`, outside all of it.
   *
   * So the nesting is mixed( related( alternative, pictures ), files ) —
   * and where there are no pictures it stays exactly the shape it was.
   */
  const inlineParts = attachments.filter((a) => a.contentId);
  const fileParts = attachments.filter((a) => !a.contentId);

  /** The body, with any pictures it refers to wrapped in with it. */
  const buildRelated = (): { headers: string[]; body: string } => {
    const alt = buildAlternative();
    if (!inlineParts.length) return alt;
    const related = mimeBoundary("rel");
    const parts: string[] = [`--${related}`, ...alt.headers, "", alt.body];
    for (const image of inlineParts) {
      const [typeLine, dispositionLine] = partNameLines(
        image.mimeType.replace(/[\r\n]+/g, "").trim() || "image/png",
        "inline",
        image.filename
      );
      parts.push(
        `--${related}`,
        typeLine,
        // Angle brackets, because that is what a Content-ID is. The body
        // says `cid:x`; the header says `<x>`.
        `Content-ID: <${image.contentId}>`,
        dispositionLine,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(image.contentBase64)
      );
    }
    parts.push(`--${related}--`);
    return {
      headers: [`Content-Type: multipart/related; boundary="${related}"`],
      body: parts.join("\r\n"),
    };
  };

  if (fileParts.length) {
    const alt = buildRelated();
    const mixed = mimeBoundary("mix");
    const parts: string[] = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${mixed}"`,
      "",
      `--${mixed}`,
      ...alt.headers,
      "",
      alt.body,
    ];
    for (const file of fileParts) {
      const [typeLine, dispositionLine] = partNameLines(
        file.mimeType.replace(/[\r\n]+/g, "").trim() || "application/octet-stream",
        "attachment",
        file.filename
      );
      parts.push(
        `--${mixed}`,
        typeLine,
        dispositionLine,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(file.contentBase64)
      );
    }
    parts.push(`--${mixed}--`);
    return parts.join("\r\n");
  }
  const alt = buildRelated();
  return [...headers, ...alt.headers, "", alt.body].join("\r\n");

}

/** Gmail refuses a message over 25 MB; say so before asking it. */
function refuseOverGmailLimit(attachments: OutgoingAttachment[]): void {
  let attachmentBytes = 0;
  for (const a of attachments) {
    const bytes = Math.floor((a.contentBase64.replace(/\s+/g, "").length * 3) / 4);
    attachmentBytes += bytes;
  }
  if (attachmentBytes > MAIL_ATTACHMENT_MAX_TOTAL_BYTES) {
    throw new PlanError(
      "Attachments exceed Gmail’s 25 MB limit. Remove some files and try again.",
      400
    );
  }
}

/**
 * What no provider is asked to send: a message to nobody, or one held to a
 * time that is not a time or has passed.
 */
function refuseUnsendable(input: {
  to: string[];
  cc?: string[];
  bcc?: string[];
  sendAt?: string;
}): void {
  // Somebody, anywhere on the envelope. A course mail goes to two dozen
  // people in Bcc and to nobody in To, which is what Bcc is for — counting
  // only To refused exactly the message Bcc exists for.
  if (!input.to.length && !input.cc?.length && !input.bcc?.length) {
    throw new PlanError("Add at least one recipient", 400);
  }

  if (input.sendAt) {
    const at = Date.parse(input.sendAt);
    if (!Number.isFinite(at)) {
      throw new PlanError("That send time is not a time", 400);
    }
    if (at <= Date.now()) {
      throw new PlanError("Choose a time that has not passed", 400);
    }
  }
}

/** What `sendMailMessage` takes. */
type OutgoingMail = Parameters<typeof sendMailMessage>[0];

/**
 * The message as MIME, the same for Gmail and Exchange: the words with the
 * signature, the quote or the forward below them, the pictures, and the
 * files. `senderName` goes on the `From` header ("" for the address alone).
 */
async function buildOutgoingMime(input: OutgoingMail, senderName: string): Promise<string> {
  const signature = await outgoingSignature(input);
  const noteWithSignature = signature
    ? `${input.body.replace(/\s+$/, "")}\n\n${signaturePlainText(signature)}`
    : input.body;
  const plainAppendix = appendixText(input);
  const plainBody = plainAppendix
    ? `${noteWithSignature.trimEnd()}\n\n${plainAppendix}`.trimStart()
    : noteWithSignature;

  // No value can carry a line break into a header of its own: see
  // mime-header.ts. In-Reply-To and References come from the message being
  // answered, so another person wrote them.
  const headers = outgoingHeaderLines({
    from: formatFromHeader(input.account, senderName),
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: encodeSubject(input.subject),
    messageId: input.rfcMessageId?.trim() || newRfcMessageId(input.account),
    inReplyTo: input.inReplyTo,
    references: input.references,
  });

  // The account's default font and size (Aptos 12pt unless changed: see
  // lib/mail/text-style), which is Outlook's own, so a reply reads like the
  // rest of the thread for the people it goes to.
  const textStyle = await getTextStyleDefault(input.account);
  const htmlMessage = Boolean(input.html || input.forward || input.quote || input.appendix);
  const sig = htmlMessage && signature ? signatureForSend(signature) : { html: "", images: [] };
  const htmlBody = htmlMessage
    ? `<div style="${bodyWrapperStyle(textStyle)}">${input.html ?? ""}${sig.html}${appendixHtml(input)}</div>`
    : null;
  return gmailRawMessage({
    headers,
    plainBody,
    htmlBody,
    attachments: [...(input.attachments ?? []), ...sig.images],
  });
}

/**
 * The MIME of an Exchange draft's copy on the server (section 14.1): the
 * same builder as a send, with no signature (it goes on at the send).
 */
export async function buildExchangeDraftMime(input: OutgoingMail): Promise<string> {
  // The pictures go as parts here too. As `data:` in the HTML they make a
  // body too long for the reader, which then shows none of it.
  return buildOutgoingMime({ ...liftPictures(input), includeSignature: false }, await exchangeSenderName(input.account));
}

/**
 * Save the message, as it would be sent, as a draft on the server, and
 * schedule that draft. The words go with the schedule, for the list and for
 * Edit (docs/mail-send-later.md, 4.7).
 */
async function scheduleFromDraft(
  input: OutgoingMail,
  asWritten: Pick<OutgoingMail, "body" | "html" | "forward">,
  provider: "gmail" | "exchange",
  raw: string
): Promise<void> {
  // With the pictures in the text, not `cid:`: Edit opens these words, and
  // there is no message beside them to find a part in.
  const words = scheduledWords(asWritten);
  await scheduleAsDraft({
    account: input.account,
    provider,
    raw,
    bcc: input.bcc ?? [],
    threadId: input.threadId,
    subject: input.subject,
    to: input.to,
    cc: input.cc ?? [],
    bodyText: words.text,
    bodyHtml: words.html,
    sendAt: input.sendAt ?? "",
  });
}

/**
 * The words a schedule keeps, for the list and for Edit.
 *
 * A reply keeps its own words: Edit opens it in the conversation, where the
 * quote is built again. A forward has nothing to build it from. Edit opens
 * it as a new message, so the forwarded message goes into the words below
 * the note, as "Edit as new" does. Without it, Edit (which takes the
 * scheduled message off) would lose the message that was forwarded.
 */
export function scheduledWords(
  input: Pick<OutgoingMail, "body" | "html" | "forward">
): { text: string; html: string | undefined } {
  if (!input.forward) return { text: input.body, html: input.html };
  const text = [input.body.trimEnd(), forwardedPlainText(input.forward)]
    .filter(Boolean)
    .join("\n\n");
  const html = `${input.html ?? ""}${forwardedHtml(input.forward)}`;
  return { text, html };
}

/**
 * A forward names the mail it was made from, so the Exchange server files
 * it with that mail and not by its subject (`forwardLinkHeaders`). A message
 * that names a mail already is left as it is.
 */
export function withForwardLink<T extends Pick<OutgoingMail, "forward" | "inReplyTo" | "references">>(input: T): T {
  if (!input.forward || input.inReplyTo || input.references) return input;
  const link = forwardLinkHeaders(input.forward);
  return link ? { ...input, ...link } : input;
}

/**
 * Send from an Exchange mailbox (exchange-send.ts). Send later does not ask
 * the server to hold it — on Exchange 2019 a held message cannot be
 * cancelled (docs/mail-exchange-ews.md, 17.1). It waits as a draft, and
 * this computer sends it (docs/mail-send-later.md).
 */
async function sendFromExchange(
  input: OutgoingMail,
  asWritten: Pick<OutgoingMail, "body" | "html" | "forward">,
  rfcMessageId: string
): Promise<{ threadId?: string; rfcMessageId?: string; queued?: boolean; outboxId?: number }> {
  const mime = await buildOutgoingMime(
    { ...withForwardLink(input), rfcMessageId },
    await exchangeSenderName(input.account)
  );
  if (input.sendAt) {
    await scheduleFromDraft(input, asWritten, "exchange", mime);
  } else {
    const viaOutbox = Boolean(tauriInvoke()) && (await localStoreServes(input.account));
    if (viaOutbox) {
      const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]
        .map((e) => e.trim())
        .filter(Boolean);
      const outboxId = await tryEnqueueProviderOutbox({
        account: input.account,
        provider: "exchange",
        threadId: input.threadId,
        recipients,
        raw: mime,
        subject: input.subject,
        to: input.to,
        draftMessageId: input.discardProviderDraft,
        rfcMessageId,
        attachments: attachmentSummaries(input.attachments),
        bodyText: input.body,
        bodyHtml: input.html,
      });
      if (outboxId !== null) {
        void flushExchangeOutbox(input.account);
        invalidateInboxCache();
        return { threadId: input.threadId, rfcMessageId, queued: true, outboxId };
      }
    }
    await sendExchangeMessage(input.account, mime, input.bcc ?? []);
  }
  // The server draft this send came from, after the send and never before.
  if (input.discardProviderDraft) await discardExchangeDraft(input.account, input.discardProviderDraft, true);
  // And this app's own copy of the draft, wherever it was kept.
  if (input.threadId) {
    await discardOwnDraftCopiesInThread(input.account, input.threadId, input.discardProviderDraft).catch(() => undefined);
  }
  invalidateInboxCache();
  return { threadId: input.threadId, rfcMessageId };
}

export async function sendMailMessage(input: {
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /** Rich-text body; when present the mail is sent as multipart/alternative. */
  html?: string;
  /** Append the shared signature (default true). */
  includeSignature?: boolean;
  /**
   * This message's own copy of the signature, which the writer changed for
   * this message only. Absent: the saved signature. See `outgoingSignature`.
   */
  signatureHtml?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  /** Stable RFC Message-ID chosen when Send was pressed, reused across retries. */
  rfcMessageId?: string;
  /** Quoted below the body (and signature) when forwarding. */
  forward?: ForwardedMessage;
  /** The original message, quoted below a reply Gmail-style. */
  quote?: QuotedMessage;
  /**
   * The thread's history, rebuilt by the composer and quoted below the
   * body. Pre-rendered, because the composer holds the thread and the
   * preview must show exactly what will be sent — one builder, two uses.
   * See lib/mail/quote-history.
   */
  appendix?: { text: string; html: string };
  /** File attachments (base64); wrapped as multipart/mixed. */
  attachments?: OutgoingAttachment[];
  /**
   * A draft the provider is holding, which this send replaces.
   *
   * Discarded after the mail is away, never before: a failed send must leave
   * the reader's draft where it was. Discarding it at all is what stops the
   * provider keeping an unsent copy of a message that has gone out.
   */
  discardProviderDraft?: string;
  /**
   * Hold the message until this time (ISO 8601). Outlook and Exchange.
   *
   * Exchange keeps it and sends it, so it goes whether or not this machine is
   * on. Gmail has nothing like it: their schedule send lives in Google's own
   * client and was never opened to the API, and holding the message here
   * instead would mean a send that quietly does not happen when the machine
   * is asleep or on a plane. So this asks the provider or it refuses.
   */
  sendAt?: string;
}): Promise<{
  messageId?: string;
  threadId?: string;
  rfcMessageId?: string;
  queued?: boolean;
  outboxId?: number;
}> {
  refuseUnsendable(input);
  const rfcMessageId = input.rfcMessageId?.trim() || newRfcMessageId(input.account);

  /*
   * The pictures in the body become parts of the message.
   *
   * Done once, above the split, because it is the same job on both
   * providers: the composer can only hold a picture as a `data:` URI, and
   * neither Gmail's web client nor Outlook will draw one of those. What
   * goes out refers to `cid:` instead, with the bytes travelling as their
   * own part — see `extractInlineImages`.
   */
  const asWritten = input;
  input = liftPictures(input);
  refuseLostParts(input);

  const provider = await resolveMailProvider(input.account);
  // Exchange: the same MIME, over EWS. Never the Gmail path below.
  if (provider === "exchange") return sendFromExchange(input, asWritten, rfcMessageId);
  // The outbox holds a Gmail message for its time; the API never could.
  const viaOutbox = provider === "gmail" && Boolean(tauriInvoke()) && (await localStoreServes(input.account));
  // Gmail over the API: the message waits as a draft and this computer
  // sends it (docs/mail-send-later.md). Not in a browser, which has no
  // store to keep the schedule in.
  if (input.sendAt && provider !== "outlook" && !viaOutbox && !canScheduleFromDraft()) {
    throw new PlanError("Send later needs the Mail app on this computer.", 400);
  }

  if (provider === "outlook") {
    // Graph's createReply pre-fills the quoted original, and the PATCH that
    // sets our body overwrites it — so an Outlook reply from here carried
    // no history at all, whatever the composer asked. The appendix is
    // rendered into the body instead, the same as the Gmail path.
    const outlookAppendix = appendixHtml(input);
    const outlookPayload: OutlookOutboxPayload = {
      account: input.account,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      body: input.body,
      html: input.html,
      includeSignature: input.includeSignature,
      signatureHtml: input.signatureHtml,
      threadId: input.threadId,
      attachments: input.attachments,
      appendixHtml: outlookAppendix || undefined,
      clientSendId: rfcMessageId,
    };
    if (!input.sendAt && Boolean(tauriInvoke()) && (await localStoreServes(input.account))) {
      const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]
        .map((e) => e.trim())
        .filter(Boolean);
      const outboxId = await tryEnqueueProviderOutbox({
        account: input.account,
        provider: "outlook",
        threadId: input.threadId,
        recipients,
        raw: JSON.stringify(outlookPayload),
        subject: input.subject,
        to: input.to,
        draftMessageId: input.discardProviderDraft,
        rfcMessageId,
        attachments: attachmentSummaries(input.attachments),
        bodyText: input.body,
        bodyHtml: input.html,
      });
      if (outboxId !== null) {
        void flushOutlookOutbox(input.account);
        invalidateInboxCache();
        return { threadId: input.threadId, rfcMessageId, queued: true, outboxId };
      }
    }
    await sendOutlookMailMessage({
      ...outlookPayload,
      sendAt: input.sendAt,
    });
    if (input.discardProviderDraft) {
      await discardOutlookDraft(input.account, input.discardProviderDraft);
    }
    invalidateInboxCache();
    // Graph sendMail doesn't return ids; keep the conversation we replied in.
    return { threadId: input.threadId, rfcMessageId };
  }

  // Only the API path needs a token; the outbox path never asks for one.
  let tokenPromise: Promise<string> | null = null;
  const tokenFor = () => (tokenPromise ??= accessTokenFor(input.account));

  const attachments = input.attachments ?? [];
  refuseOverGmailLimit(attachments);

  // The name Gmail already puts on their mail. Never throws: an account we
  // cannot ask sends with the bare address, the way every send did before.
  // A Gmail on an app password has no token: its name was given when it
  // was connected, and it sends through the outbox.
  //
  // Through the outbox the token is only for that name, so failing to get
  // one is not a reason to stop: a reply sent through the outbox failed
  // with "Load failed" when the token refresh lost its connection, and
  // nothing was queued (2026-10-30). Send later still needs the token for
  // its draft, so it still stops.
  const gmailToken = await tokenFor().catch((err: unknown) => {
    if (isGmailAppPasswordError(err)) return undefined;
    if (viaOutbox && !input.sendAt) {
      console.warn("mail: no Gmail token for the sender name; sending with the stored one", err);
      return undefined;
    }
    throw err;
  });
  const senderName = await senderNameFor(input.account, { token: gmailToken, provider: "gmail" });
  const raw = await buildOutgoingMime({ ...input, rfcMessageId }, senderName);

  // Send later, on a Gmail with a sign-in: as a draft this computer sends
  // (docs/mail-send-later.md), local copy or not. The draft keeps the words
  // the list and Edit show, and cannot go twice. Only a Gmail on an app
  // password, which has no API to keep a draft, uses the outbox's time.
  if (input.sendAt && gmailToken && canScheduleFromDraft()) {
    try {
      await scheduleFromDraft(input, asWritten, "gmail", raw);
    } catch (err) {
      translateGmailError(err, input.account);
    }
    if (input.discardProviderDraft) {
      await discardGmailDraft(gmailToken, input.discardProviderDraft, input.threadId);
    }
    invalidateInboxCache();
    return { threadId: input.threadId, rfcMessageId };
  }

  if (viaOutbox) {
    // Written to the outbox and sent by the worker over SMTP; the bubble
    // stays dashed until the worker confirms the send (`mail-sync-sent`).
    const invoke = tauriInvoke();
    if (invoke) {
      const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]
        .map((e) => e.trim())
        .filter(Boolean);
      const outboxId = (await invoke("mail_sync_send", {
        account: input.account,
        threadId: input.threadId ?? null,
        recipients,
        raw,
        subject: input.subject,
        to: input.to,
        sendAt: input.sendAt ? Date.parse(input.sendAt) : null,
        // Discarded by the worker once the send has gone through, not
        // here: a message the server refused kept its draft that way.
        draftMessageId: input.discardProviderDraft ?? null,
        provider: "gmail",
        rfcMessageId,
        attachments: attachmentSummaries(input.attachments),
        bodyText: input.body,
        bodyHtml: input.html ?? null,
      })) as number;
      invalidateInboxCache();
      return {
        threadId: input.threadId,
        rfcMessageId,
        queued: !input.sendAt,
        outboxId: typeof outboxId === "number" ? outboxId : undefined,
      };
    }
  }

  let sent: { id: string; threadId?: string } | undefined;
  try {
    sent = await sendRawMessage(await tokenFor(), raw, input.threadId);
  } catch (err) {
    translateGmailError(err, input.account);
  }
  if (input.discardProviderDraft) {
    await discardGmailDraft(
      await tokenFor(),
      input.discardProviderDraft,
      sent?.threadId ?? input.threadId
    );
  }
  invalidateInboxCache();
  return {
    messageId: sent?.id,
    threadId: sent?.threadId ?? input.threadId,
    rfcMessageId,
  };
}
