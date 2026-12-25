/*
 * Sending on Outlook: a draft, a message sent now or at a time Exchange
 * holds it to, the scheduled ones listed, and a scheduled one sent now or
 * put back.
 */

import "server-only";
import { GRAPH_ATTEMPTS, GRAPH_RETRY_STATUS, graphFetch, retryAfterMs } from "@/lib/outlook/graph";
import { DEFERRED_SEND_TIME, deleteOutlookMessage, type GraphMessage, MESSAGE_LIST_SELECT, WITH_DEFERRED_SEND_TIME } from "@/lib/outlook/api";

type GraphSendRecipient = { emailAddress: { address: string } };

function toRecipients(emails: string[]): GraphSendRecipient[] {
  return emails
    .map((e) => e.trim())
    .filter(Boolean)
    .map((address) => ({ emailAddress: { address } }));
}

/**
 * Custom extended property stamped on outgoing Outlook messages so that if a
 * send drops mid-flight we can check Sent Items before retrying.
 */
const CLIENT_SEND_ID = "String {66f5a359-4659-4830-9070-00047ec6ac6e} Name DHClientSendId";

type OutlookAttachment = {
  filename: string;
  mimeType: string;
  contentBase64: string;
  /** Set on a picture written into the body: what its `cid:` names. */
  contentId?: string;
};

/**
 * The most one request can carry. Graph takes a file of less than 3 MB in a
 * request, and a larger one in pieces (an upload session).
 */
const MAX_FILE_IN_REQUEST = 3 * 1024 * 1024 - 1;
/** One piece of a large file. Graph asks for less than 4 MB. */
const UPLOAD_PIECE = 10 * 320 * 1024;

const cleanBase64 = (a: OutlookAttachment) => a.contentBase64.replace(/\s+/g, "");
const byteSize = (a: OutlookAttachment) => Math.floor((cleanBase64(a).replace(/=+$/, "").length * 3) / 4);

/**
 * One file as Graph takes it.
 *
 * A picture written into the body, rather than hung off the end of it, says
 * two things: `isInline` keeps it out of the paperclip list, and `contentId`
 * is what the body's `cid:` resolves against. Without the id the picture
 * arrives as an attachment and the body draws a hole. An ordinary file is
 * the plain object it always was.
 */
function fileAttachment(a: OutlookAttachment) {
  return {
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: a.filename,
    contentType: a.mimeType || "application/octet-stream",
    contentBytes: cleanBase64(a),
    ...(a.contentId ? { isInline: true, contentId: a.contentId } : null),
  };
}

/** A file of 3 MB or more, in pieces. */
async function uploadInPieces(accessToken: string, messageId: string, a: OutlookAttachment): Promise<void> {
  const bytes = Uint8Array.from(atob(cleanBase64(a)), (c) => c.charCodeAt(0));
  const session = await graphFetch<{ uploadUrl?: string }>(
    accessToken,
    `/me/messages/${messageId}/attachments/createUploadSession`,
    {
      method: "POST",
      body: JSON.stringify({
        AttachmentItem: {
          attachmentType: "file",
          name: a.filename,
          size: bytes.length,
          contentType: a.mimeType || "application/octet-stream",
          ...(a.contentId ? { isInline: true, contentId: a.contentId } : null),
        },
      }),
    }
  );
  if (!session?.uploadUrl) throw new Error("Graph gave no upload address");
  for (let from = 0; from < bytes.length; from += UPLOAD_PIECE) {
    const piece = bytes.slice(from, Math.min(from + UPLOAD_PIECE, bytes.length));
    const res = await putPiece(session.uploadUrl, piece, `bytes ${from}-${from + piece.length - 1}/${bytes.length}`, a.filename);
    if (!res.ok) {
      const err = new Error(`Outlook did not take ${a.filename} (${res.status})`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
  }
}

/**
 * One piece to the upload address. "Not now" (429, 503, 504) is asked again
 * after a wait, as `graphFetch` does.
 *
 * No Authorization: the address carries its own, and Graph asks that the
 * token does not go with it. The host is Microsoft's choice, and the app's
 * content security policy must name it. When the web view refuses a host it
 * says only "Load failed", so the host is put in the error.
 */
async function putPiece(uploadUrl: string, piece: Uint8Array<ArrayBuffer>, range: string, filename: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "Content-Range": range },
      body: piece,
    }).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(`${filename} could not be sent to ${new URL(uploadUrl).host}: ${why}`);
    });
    if (!GRAPH_RETRY_STATUS.has(res.status) || attempt >= GRAPH_ATTEMPTS - 1) return res;
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs(res, attempt)));
  }
}

/**
 * Put the files on a draft, one request each.
 *
 * Not in the PATCH that fills the draft. `attachments` is not a property
 * that Graph lets a PATCH change: the files of every reply sent that way
 * were at risk with nothing said.
 */
async function attachToDraft(accessToken: string, messageId: string, files: OutlookAttachment[]): Promise<void> {
  for (const file of files) {
    if (byteSize(file) > MAX_FILE_IN_REQUEST) await uploadInPieces(accessToken, messageId, file);
    else {
      await graphFetch(accessToken, `/me/messages/${messageId}/attachments`, {
        method: "POST",
        body: JSON.stringify(fileAttachment(file)),
      });
    }
  }
}

/** Do these files fit in one request together with the message? */
function fitInOneRequest(files: OutlookAttachment[]): boolean {
  return files.reduce((sum, f) => sum + byteSize(f), 0) <= MAX_FILE_IN_REQUEST;
}

/**
 * Make a draft, fill it and put its files on it.
 *
 * All of it or none: when a file is refused the draft is taken away again.
 * The caller then says that the message did not go, and a second try starts
 * clean, with no half message left in Drafts.
 */
async function makeFilledDraft(
  accessToken: string,
  input: { replyToMessageId?: string; fields: Record<string, unknown>; attachments: OutlookAttachment[] }
): Promise<{ id: string; webLink?: string }> {
  const draft = input.replyToMessageId
    ? await graphFetch<GraphMessage>(accessToken, `/me/messages/${input.replyToMessageId}/createReply`, {
        method: "POST",
        body: "{}",
      })
    : await graphFetch<GraphMessage>(accessToken, "/me/messages", {
        method: "POST",
        body: JSON.stringify(input.fields),
      });
  if (!draft.id) throw new Error("Graph returned no draft id");
  try {
    let webLink = draft.webLink;
    if (input.replyToMessageId) {
      const filled = await graphFetch<GraphMessage>(accessToken, `/me/messages/${draft.id}`, {
        method: "PATCH",
        body: JSON.stringify(input.fields),
      });
      webLink = filled?.webLink ?? webLink;
    }
    await attachToDraft(accessToken, draft.id, input.attachments);
    return { id: draft.id, webLink };
  } catch (err) {
    await graphFetch(accessToken, `/me/messages/${draft.id}`, { method: "DELETE" }).catch((left: unknown) =>
      console.warn("[mail] a half-made Outlook draft was not taken away:", left)
    );
    throw err;
  }
}

/**
 * Write the message into the mailbox as a draft, and leave it there.
 *
 * The same shape a send takes, stopping one step earlier: Graph makes the
 * message, we fill it in, and nothing is sent. It lands in Drafts, where
 * every client signed in to this mailbox will find it — which is the point,
 * because the client the reader wants is not this one.
 *
 * A reply goes through `createReply` so it keeps its conversation, exactly
 * as a sent reply does. The body Graph pre-fills is overwritten by ours,
 * appendix and all — see the note in `sendMailMessage`.
 */
export async function createOutlookDraft(
  accessToken: string,
  input: {
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    html: string;
    /** Reply to this Graph message id (keeps the conversation). */
    replyToMessageId?: string;
    attachments?: OutlookAttachment[];
  }
): Promise<{ id: string; webLink?: string }> {
  return makeFilledDraft(accessToken, {
    replyToMessageId: input.replyToMessageId,
    fields: {
      subject: input.subject,
      body: { contentType: "HTML", content: input.html },
      toRecipients: toRecipients(input.to),
      ccRecipients: toRecipients(input.cc ?? []),
      bccRecipients: toRecipients(input.bcc ?? []),
    },
    attachments: input.attachments ?? [],
  });
}

export async function sendOutlookMail(
  accessToken: string,
  input: {
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    html: string;
    /** Reply to this Graph message id (keeps the conversation). */
    replyToMessageId?: string;
    /** ISO 8601 UTC time to hold the message until. */
    sendAt?: string;
    /** Stable client id for Sent Items verification before retrying. */
    clientSendId?: string;
    attachments?: OutlookAttachment[];
  }
): Promise<void> {
  const extProps: { id: string; value: string }[] = [];
  if (input.sendAt) {
    extProps.push({ id: DEFERRED_SEND_TIME, value: input.sendAt });
  }
  if (input.clientSendId && !input.sendAt) {
    extProps.push({ id: CLIENT_SEND_ID, value: input.clientSendId });
  }
  const deferred = extProps.length ? { singleValueExtendedProperties: extProps } : null;
  const attachments = input.attachments ?? [];
  const fields = {
    subject: input.subject,
    body: { contentType: "HTML", content: input.html },
    toRecipients: toRecipients(input.to),
    ccRecipients: toRecipients(input.cc ?? []),
    bccRecipients: toRecipients(input.bcc ?? []),
    ...deferred,
  };

  // A reply, to keep its conversation. Files too large for one request also
  // need a draft to go on.
  if (input.replyToMessageId || !fitInOneRequest(attachments)) {
    const draft = await makeFilledDraft(accessToken, {
      replyToMessageId: input.replyToMessageId,
      fields,
      attachments,
    });
    await graphFetch(accessToken, `/me/messages/${draft.id}/send`, {
      method: "POST",
      body: "{}",
    });
    return;
  }

  await graphFetch(accessToken, "/me/sendMail", {
    method: "POST",
    body: JSON.stringify({
      message: {
        ...fields,
        ...(attachments.length ? { attachments: attachments.map(fileAttachment) } : {}),
      },
      saveToSentItems: true,
    }),
  });
}

/** The time this message is being held until, if it is being held at all. */
export function deferredSendTimeOf(message: GraphMessage): string | null {
  const held = (message.singleValueExtendedProperties ?? []).find(
    (p) => p.id?.toLowerCase() === DEFERRED_SEND_TIME.toLowerCase()
  );
  const value = held?.value?.trim();
  if (!value) return null;
  // Graph answers these without a zone. They are UTC, and read as local time
  // they would be hours out — which for a send time is the whole point of it.
  const iso = /(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * The messages Exchange is holding, and when each goes.
 *
 * For one conversation, or the whole mailbox when no conversation is named.
 *
 * A held message lives in Drafts until its time, so this is the drafts query
 * with the deferred time asked for alongside. Which of them are actually
 * held is decided here rather than in the filter: Graph refuses or quietly
 * mishandles `$filter` over extended properties often enough that reading
 * the page and looking is the reliable way round.
 */
export async function listOutlookScheduledMessages(
  accessToken: string,
  conversationId?: string
): Promise<{ message: GraphMessage; sendAt: string }[]> {
  const escaped = conversationId?.replace(/'/g, "''");
  const params = new URLSearchParams({
    $filter: escaped
      ? `conversationId eq '${escaped}' and isDraft eq true`
      : "isDraft eq true",
    $select: `${MESSAGE_LIST_SELECT},body`,
    $expand: WITH_DEFERRED_SEND_TIME,
    $top: conversationId ? "20" : "50",
  });
  const data = await graphFetch<{ value?: GraphMessage[] }>(
    accessToken,
    `/me/messages?${params.toString()}`
  );
  const held: { message: GraphMessage; sendAt: string }[] = [];
  for (const message of data.value ?? []) {
    const sendAt = deferredSendTimeOf(message);
    if (sendAt) held.push({ message, sendAt });
  }
  return held.sort((a, b) => a.sendAt.localeCompare(b.sendAt));
}

/** Write the time on a draft, or take it off with null. */
async function patchDeferredSend(accessToken: string, messageId: string, sendAt: string | null): Promise<void> {
  await graphFetch(accessToken, `/me/messages/${messageId}`, {
    method: "PATCH",
    body: JSON.stringify({
      singleValueExtendedProperties: [{ id: DEFERRED_SEND_TIME, value: sendAt }],
    }),
  });
}

const statusOf = (err: unknown) => (err as { status?: number } | null)?.status;

/** Whether the mailbox still has the message. Throws when it cannot say. */
async function stillThere(accessToken: string, messageId: string): Promise<boolean> {
  try {
    await graphFetch(accessToken, `/me/messages/${messageId}?$select=id`);
    return true;
  } catch (err) {
    if (statusOf(err) === 404) return false;
    throw err;
  }
}

/**
 * An ordinary draft with no time in the place of a held message. Answers
 * the id of the draft.
 *
 * The copy has its time taken off before the original goes. So a stop at
 * any step leaves the original held, or an ordinary draft, and never two
 * messages that go or none at all.
 */
async function replaceWithFreeDraft(accessToken: string, messageId: string): Promise<string> {
  const copy = await graphFetch<{ id: string }>(accessToken, `/me/messages/${messageId}/copy`, {
    method: "POST",
    body: JSON.stringify({ destinationId: "drafts" }),
  });
  const dropCopy = () => deleteOutlookMessage(accessToken, copy.id).catch(() => {});
  try {
    await patchDeferredSend(accessToken, copy.id, null);
  } catch (err) {
    await dropCopy();
    throw err;
  }
  try {
    await deleteOutlookMessage(accessToken, messageId);
  } catch (err) {
    // Not there: it went, or was deleted, while this ran.
    if (statusOf(err) === 404) {
      await dropCopy();
      throw err;
    }
    // The answer can be lost after the delete is done. When the mailbox
    // cannot say either, the copy stays: it is a draft and does not go.
    if (await stillThere(accessToken, messageId)) {
      await dropCopy();
      throw err;
    }
  }
  return copy.id;
}

/**
 * Give a held message another time, or none (null). Answers the id of the
 * draft that has it now.
 *
 * Outlook.com does not let a message that was sent with a time be changed:
 * 403 ErrorAccessDenied, "Cannot save changes made to an item to store"
 * (measured 2026-12-25). It can be copied and deleted, so there the draft
 * is a copy.
 */
async function changeDeferredSend(accessToken: string, messageId: string, sendAt: string | null): Promise<string> {
  try {
    await patchDeferredSend(accessToken, messageId, sendAt);
    return messageId;
  } catch (err) {
    if (statusOf(err) !== 403) throw err;
  }
  const draft = await replaceWithFreeDraft(accessToken, messageId);
  if (sendAt) await patchDeferredSend(accessToken, draft, sendAt);
  return draft;
}

/**
 * Stop holding it. The message stays a draft until something sends it.
 * Answers the draft's id, which can be a new one.
 */
export async function clearOutlookDeferredSend(accessToken: string, messageId: string): Promise<string> {
  return changeDeferredSend(accessToken, messageId, null);
}

/**
 * Hold it until another time: the same two steps as Send now (change the
 * time on the draft, then send it), with a new time rather than none. The
 * send hands the draft back to Exchange, which holds it to the new time.
 */
export async function rescheduleOutlookDeferredSend(
  accessToken: string,
  messageId: string,
  sendAt: string
): Promise<void> {
  const draft = await changeDeferredSend(accessToken, messageId, sendAt);
  try {
    await sendOutlookDraftNow(accessToken, draft);
  } catch (err) {
    // A copy with a time that was not handed in looks scheduled, and never goes.
    if (draft !== messageId) await patchDeferredSend(accessToken, draft, null).catch(() => {});
    throw err;
  }
}

/** Send a draft the mailbox is already holding, as it stands. */
export async function sendOutlookDraftNow(
  accessToken: string,
  messageId: string
): Promise<void> {
  await graphFetch(accessToken, `/me/messages/${messageId}/send`, {
    method: "POST",
    body: "{}",
  });
}

/**
 * Check whether Sent Items already holds a message stamped with `clientSendId`.
 * Returns the Graph message id if found, or null when definitely absent.
 */
export async function findOutlookSentByClientId(
  accessToken: string,
  clientSendId: string
): Promise<string | null> {
  const id = clientSendId.trim();
  if (!id) return null;
  const escaped = id.replace(/'/g, "''");
  const params = new URLSearchParams({
    $filter: `singleValueExtendedProperties/Any(ep: ep/id eq '${CLIENT_SEND_ID}' and ep/value eq '${escaped}')`,
    $select: "id",
    $top: "1",
  });
  const data = await graphFetch<{ value?: { id?: string }[] }>(
    accessToken,
    `/me/mailFolders/sentitems/messages?${params.toString()}`
  );
  return data.value?.[0]?.id ?? null;
}
