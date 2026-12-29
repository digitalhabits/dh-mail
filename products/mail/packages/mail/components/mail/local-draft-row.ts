import { htmlToPlainText } from "@/lib/client-email-html";
import { emailsOfRecipients } from "@/lib/mail/contact-list-types";
import type { listMailDrafts } from "@/lib/mail/local-drafts";
import type { MailDraftRow } from "@/lib/mail/types";

/** One of ours, as a row. */
export function localDraftRow(draft: Awaited<ReturnType<typeof listMailDrafts>>[number]): MailDraftRow {
  const body = htmlToPlainText(draft.body ?? "").trim();
  if (draft.kind === "compose") {
    return {
      id: draft.key,
      origin: "here",
      account: draft.from ?? "",
      threadId: null,
      subject: draft.subject.trim() || "(no subject)",
      snippet: body,
      to: emailsOfRecipients(draft.toList),
      updatedAt: new Date(draft.updatedAt).toISOString(),
      ...(draft.handedOver
        ? { handedOverAt: new Date(draft.handedOver.at).toISOString() }
        : null),
    };
  }
  return {
    id: draft.key,
    origin: "here",
    account: draft.account,
    threadId: draft.threadId,
    // A reply draft has no subject of its own; the thread owns it. The row
    // leans on the recipients and the text instead.
    subject: "",
    snippet: body,
    to: emailsOfRecipients(draft.toList),
    updatedAt: new Date(draft.updatedAt).toISOString(),
    ...(draft.handedOver
      ? { handedOverAt: new Date(draft.handedOver.at).toISOString() }
      : null),
  };
}
