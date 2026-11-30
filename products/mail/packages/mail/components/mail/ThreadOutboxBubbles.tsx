"use client";

import { MailBubble, type OutboxStatus } from "@/components/mail/MailBubble";
import type { OutboxEntry } from "@/components/mail/thread-messages";
import { normalizeRfcMessageId } from "@/lib/mail/rfc-message-id";
import type { MailMessage, MailScheduledMessage } from "@/lib/mail/types";

/**
 * Persistent SQLite outbox rows for the open thread, drawn as dashed bubbles
 * when not already covered by an in-memory optimistic bubble or a synced copy.
 */
export function ThreadOutboxBubbles({
  threadOutbox,
  outbox,
  threadMessages,
  threadSubject,
  inPeople,
  zoom,
  actOnThreadOutbox,
  editThreadOutbox,
}: {
  threadOutbox: MailScheduledMessage[];
  outbox: Record<string, OutboxEntry>;
  threadMessages: MailMessage[];
  threadSubject: string;
  inPeople: boolean;
  zoom: number;
  actOnThreadOutbox: (id: string, action: "retry" | "cancel") => Promise<unknown> | void;
  editThreadOutbox: (item: MailScheduledMessage) => Promise<unknown> | void;
}) {
  const visible = threadOutbox.filter((item) => {
    const numId = Number(item.id);
    const itemRfc = normalizeRfcMessageId(item.rfcMessageId);
    for (const entry of Object.values(outbox)) {
      if (Number.isFinite(numId) && entry.outboxId === numId) return false;
      if (itemRfc && normalizeRfcMessageId(entry.request.rfcMessageId) === itemRfc) {
        return false;
      }
    }
    if (
      itemRfc &&
      threadMessages.some((msg) => normalizeRfcMessageId(msg.rfcMessageId) === itemRfc)
    ) {
      return false;
    }
    return true;
  });
  if (!visible.length) return null;

  return (
    <>
      {visible.map((item) => {
        const status: OutboxStatus =
          item.status === "failed"
            ? "failed"
            : item.status === "unconfirmed"
              ? "unconfirmed"
              : item.status === "stuck"
                ? "stuck"
                : item.status === "sending" && item.error
                  ? "waiting"
                  : "sending";
        const actionable = status !== "sending";
        return (
          <div
            key={`outbox-${item.id}`}
            data-mail-bubble="1"
            data-message-id={`outbox-${item.id}`}
            className="min-w-0"
          >
            <MailBubble
              message={{
                id: `local-outbox-${item.id}`,
                rfcMessageId: item.rfcMessageId,
                fromName: "You",
                fromEmail: item.account,
                toEmails: item.to,
                ccEmails: item.cc,
                sentAt: item.sendAt,
                bodyText: item.bodyText,
                bodyHtml: item.bodyHtml,
                attachments: item.attachments?.map((a, idx) => ({
                  attachmentId: `local-${idx}`,
                  filename: a.filename,
                  mimeType: a.mimeType,
                  size: a.size,
                })),
                own: true,
              }}
              account={item.account}
              subject={item.subject || threadSubject}
              defaultAllowImages={inPeople}
              sendStatus={status}
              sendError={item.error}
              zoom={zoom}
              onRetrySend={actionable ? () => void actOnThreadOutbox(item.id, "retry") : undefined}
              onEditSend={actionable ? () => void editThreadOutbox(item) : undefined}
              onCancelSend={actionable ? () => void actOnThreadOutbox(item.id, "cancel") : undefined}
              onPreviewAttachment={() => {}}
            />
          </div>
        );
      })}
    </>
  );
}
