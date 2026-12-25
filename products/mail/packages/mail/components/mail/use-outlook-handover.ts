"use client";

/*
 * "Open in Outlook instead", off the pane component: the message in the
 * composer goes to Outlook, as a draft in a mailbox this app holds or as a
 * new Outlook message with the body on the pasteboard. ThreadPane hands in
 * what the composer holds. What comes back is the function and whether a
 * hand-over is running.
 *
 * Nothing here writes the composer. It reads the values of one render, and
 * every one of them is in the dependency list: a value left out of that list
 * can send a forward to Outlook under a reply's subject. If the
 * hand-over needs a new value, add it to the input and to the list.
 */

import * as React from "react";
import { toast } from "@/lib/mail/toast";
import { tauriInvoke } from "@/lib/mail/store/tauri";
import {
  ccBackToSelf,
  handoverFiles,
  saveAttachmentsForHandover,
  withoutTrailingSignature,
  openReplyInOutlook,
  replyAnchor,
} from "@/lib/mail/outlook-compose";
import { sanitizeEmailHtml } from "@/lib/mail/email-html";
import { forwardedHtml, forwardedPlainText, sourceSubjectOf } from "@/lib/mail/forwarded-message";
import { quotedReplyMessage } from "@/lib/mail/reaction-message";
import type { useDraftAttachments } from "@/components/mail/draft-attachments";
import { bodyHasContent, bodyToEmailHtml, htmlToPlainText } from "@/lib/client-email-html";
import { formatEmailBody } from "@/lib/email-mime";
import { whySendStops } from "@/lib/mail/send-check";
import { decodeHtmlEntities } from "@/lib/html-entities";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import {
  flattenRecipientsForSend,
  type MailRecipient,
} from "@/lib/mail/contact-list-types";
import { messageStamp } from "@/lib/mail/date-format";
import { markDraftHandedOver, threadDraftKey } from "@/lib/mail/local-drafts";
import type { MailMessage, MailThreadDetail } from "@/lib/mail/types";
import { mailSay } from "@/lib/mail/i18n";
import { formatShortcut } from "@/lib/mail/shortcuts";

/** What the toast says, by how the message reached Outlook. */
const OPENED_SAYS = {
  replyDraft: "outlookReplyDraftMade",
  draft: "outlookDraftMade",
  url: "outlookIsOpen",
  paste: "outlookIsOpenPaste",
} as const;

/** The quoted message as the send and the hand-over carry it. */
type QuotePayload = Parameters<typeof quotedReplyMessage>[1];
/** What `useDraftAttachments().payload()` answers. */
type AttachmentPayload = Awaited<
  Parameters<typeof saveAttachmentsForHandover>[0]
>;

export function useOutlookHandover(input: {
  account: string;
  threadId: string;
  thread: MailThreadDetail | null;
  /** The strip as shown, with the files that could not be read. */
  attachItems: ReturnType<typeof useDraftAttachments>["items"];
  attachmentPayload: () => AttachmentPayload;
  attachmentsReady: boolean;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  fromAccount: string;
  /** The mailbox the draft is made in. Empty means no mailbox of ours. */
  outlookTarget: string | null | undefined;
  outlookElsewhere: boolean;
  historyAppendix: { text: string; html: string } | null;
  includeSignature: boolean;
  /** The message's own copy of the signature; null when it is the saved one. */
  signatureHtml: string | null;
  quoteMessageId: string | null;
  quotePayload: QuotePayload;
  reply: string;
  replyText: string;
  forwarding: boolean;
  forwardSource: MailMessage | undefined;
  outgoingSubject: string;
  /** The reader's signature, as HTML. It is taken off the end of the body. */
  signature: string | undefined;
  /**
   * Close the composer. Its identity never changes, so the toast's button
   * can hold it for its twelve seconds — see `close` in useThreadComposer.
   */
  closeComposer: () => void;
}) {
  const {
    account,
    threadId,
    thread,
    attachItems,
    attachmentPayload,
    attachmentsReady,
    toList,
    ccList,
    fromAccount,
    outlookTarget,
    outlookElsewhere,
    historyAppendix,
    includeSignature,
    signatureHtml,
    quoteMessageId,
    quotePayload,
    reply,
    replyText,
    forwarding,
    forwardSource,
    outgoingSubject,
    signature,
    closeComposer,
  } = input;

  /**
   * Finish this one in Outlook.
   *
   * Not a file handed to Outlook: it previews such a file read-only, which
   * is a message to look at rather than one to write. The draft is made in
   * the mailbox instead, where Outlook is already looking — it appears in
   * Drafts, formatted, editable, in the conversation it answers.
   *
   * Nothing here is sent and nothing is thrown away: the reply stays in this
   * composer, so the reader who changes their mind has lost nothing.
   */
  const [handingOver, setHandingOver] = React.useState(false);
  /**
   * The copy this app is keeping, once the message has gone to Outlook.
   *
   * A handover is not a send: the message is in Outlook, or on the
   * pasteboard, and whether it ever leaves is decided over there. So the
   * draft stays here — and then stays, and stays, because nothing in this
   * app will ever see it sent. That is how a Drafts list fills with mail
   * that went out weeks ago.
   *
   * The reader is the only one who knows, and they know it now, with the
   * message in front of them in Outlook. So the toast asks. One press, and
   * the composer closes the way discarding closes it.
   */
  const handoverDiscard = React.useCallback(
    () => ({
      action: {
        label: mailSay("discardTheCopyHere"),
        onClick: () => closeComposer(),
      },
      duration: 12_000,
    }),
    [closeComposer]
  );

  const openInOutlook = React.useCallback(async () => {
    const attachments = attachmentPayload();
    const flatTo = flattenRecipientsForSend(toList);
    const flatCc = flattenRecipientsForSend(ccList);
    if (!thread || !flatTo.emails.length || handingOver) return;
    const stop = whySendStops({ files: attachItems, ready: attachmentsReady, editorHtml: reply });
    if (stop) {
      toast.error(stop);
      return;
    }
    const chatNoQuote = Boolean(thread.chat && thread.chat.noQuote !== false);
    /**
     * A forward hands over as a forward.
     *
     * If this built a reply whatever the composer was doing, the subject
     * goes over as "Re:" and the message being forwarded is left behind.
     * What opens in Outlook is then an empty reply to the wrong subject.
     * The forward carries its own subject — the writer's, if they changed
     * it — and the message underneath.
     */
    const forwardHandover = forwarding && forwardSource
      ? {
          fromName: forwardSource.fromName,
          fromEmail: forwardSource.fromEmail,
          date: messageStamp(forwardSource.sentAt),
          subject: sourceSubjectOf(forwardSource, thread.subject),
          to: forwardSource.toEmails,
          text: decodeHtmlEntities(
            formatEmailBody(forwardSource.bodyText)
          ).trim(),
          html: forwardSource.bodyHtml
            ? // The pictures in it too, for a draft made in the mailbox. A
              // draft that Outlook makes itself drops a `data:` picture.
              sanitizeEmailHtml(forwardSource.bodyHtml, outlookTarget ? forwardSource.inlineImages : undefined)
            : undefined,
        }
      : undefined;
    const handoverSubject = outgoingSubject;
    // A picked message is a card only in a chat-style thread; elsewhere it
    // is a plain reply with the history cut there. See use-thread-send.
    const pickedQuote = quoteMessageId && chatNoQuote ? quotePayload : undefined;
    const noQuote = chatNoQuote;
    const composed = quotedReplyMessage(
      replyText,
      pickedQuote,
      bodyHasContent(reply) ? bodyToEmailHtml(reply) : undefined
    );
    setHandingOver(true);
    try {
      /*
        No mailbox of ours: Outlook makes the draft itself.

        The mailbox the reader wants is often one this app can never hold a
        token for — a university that will not approve a third-party client
        cannot be handed a draft over Graph either. Outlook holds it, so
        Outlook is asked to make the draft: a reply in the conversation, or
        a new message. Only when Outlook cannot be asked does a new Outlook
        message open, with the body on the pasteboard.
      */
      if (!outlookTarget) {
        const html = bodyHasContent(reply) || pickedQuote ? composed.html : "";
        // Outlook adds its own signature to what it opens; ours stays here.
        const own = withoutTrailingSignature(
          { html: html || composed.text, text: composed.text },
          htmlToPlainText(signature ?? "")
        );
        // A copy back to the mailbox it was written from, so what goes
        // out from Outlook lands in this app's mail too.
        const cc = ccBackToSelf({
          from: fromAccount,
          to: flatTo.emails,
          cc: flatCc.emails,
        });
        /*
          The files, and the pictures in the body.

          A draft that Outlook makes takes them as attachments. The other
          route cannot carry them: a mailto: has no files, and Outlook
          drops a `data:` picture from a paste. Then they go to the
          downloads folder with the file manager pointed at them, and the
          toast says where they are, or that they did not travel.
        */
        const travelling = handoverFiles(attachments, own.html);
        const opened = await openReplyInOutlook({
          own,
          // A forward carries the message it forwards, as a send writes it.
          history: forwardHandover
            ? { html: forwardedHtml(forwardHandover), text: forwardedPlainText(forwardHandover) }
            : noQuote || forwarding
              ? null
              : historyAppendix,
          anchor: forwarding ? null : replyAnchor(thread.messages),
          threadSubject: thread.subject,
          subject: handoverSubject,
          from: fromAccount,
          to: flatTo.emails,
          cc,
          bcc: [...flatTo.bccEmails, ...flatCc.bccEmails],
          files: travelling,
        });
        // What did happen here, recorded: the words went to Outlook. See
        // markDraftHandedOver, and the list, which says so rather than
        // showing the copy as an unfinished letter.
        void markDraftHandedOver(threadDraftKey(account, threadId), fromAccount);
        const filesInDraft = opened === "replyDraft" || opened === "draft";
        const savedFiles = filesInDraft ? 0 : await saveAttachmentsForHandover(travelling);
        toast.success(
          mailSay(OPENED_SAYS[opened], { key: formatShortcut({ key: "v", meta: true }) }),
          {
            ...(travelling.length && !filesInDraft
              ? {
                  description: savedFiles
                    ? mailSay("outlookFilesInDownloads", {
                        count: `${savedFiles} file${savedFiles === 1 ? "" : "s"}`,
                      })
                    : mailSay("outlookFilesLeftBehind", {
                        count: `${travelling.length} file${travelling.length === 1 ? "" : "s"}`,
                      }),
                  duration: 12_000,
                }
              : null),
            ...handoverDiscard(),
          }
        );
        return;
      }
      await apiJson("/api/mail/outlook-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account: outlookTarget,
          to: flatTo.emails,
          cc: flatCc.emails.length ? flatCc.emails : undefined,
          bcc: [...flatTo.bccEmails, ...flatCc.bccEmails].length
            ? [...flatTo.bccEmails, ...flatCc.bccEmails]
            : undefined,
          subject: handoverSubject,
          body: composed.text,
          html:
            bodyHasContent(reply) || pickedQuote ? composed.html : undefined,
          // The signature belongs to the mailbox the draft is made in, and
          // the reader picks it up there — asking for this one's would put
          // a Digital Habits sign-off on a university address.
          includeSignature: outlookElsewhere ? false : includeSignature,
          // And the copy of it that the writer changed, if they did.
          signatureHtml: outlookElsewhere ? undefined : (signatureHtml ?? undefined),
          /*
            Threaded only where the conversation exists.

            Graph finds the message to reply to by this id, in this mailbox.
            A thread that arrived somewhere else — forwarded in from the
            university, most of the time — has no such id here, so the draft
            is a new message: right recipients, right subject, no place in
            the conversation on this side. Nothing is lost that this end
            ever had.
          */
          threadId:
            !outlookElsewhere && fromAccount === account && !forwarding
              ? threadId
              : undefined,
          // The message being forwarded, under whatever was typed above it.
          forward: forwardHandover,
          appendix:
            noQuote || !historyAppendix
              ? undefined
              : { text: historyAppendix.text, html: historyAppendix.html },
          attachments: attachments.length ? attachments : undefined,
        }),
      });
      // The draft is in the mailbox whether or not Outlook can be raised, so
      // a Mac without it still gets the good news and where to look.
      /*
        The draft is made either way, so a window that will not come
        forward is worth saying out loud rather than logging: the reader is
        looking at this toast, not at a console, and "it did nothing" is
        what a silent failure looks like from there.
      */
      const invoke = tauriInvoke();
      const refused = invoke
        ? await invoke("activate_outlook").then(
            () => "",
            (err: unknown) => {
              console.warn("[mail] couldn't bring Outlook forward:", err);
              // What Rust said, which is what `open` said. A reason on the
              // screen is the difference between a bug report and a shrug.
              return err instanceof Error
                ? err.message
                : String(err) || mailSay("outlookDidNotOpen");
            }
          )
        : mailSay("outlookDidNotOpen");
      const landed = outlookElsewhere
        ? mailSay("draftIsInOutlookFrom", { account: outlookTarget })
        : mailSay("draftIsInOutlook");
      void markDraftHandedOver(threadDraftKey(account, threadId), fromAccount);
      toast.success(landed, {
        ...(refused ? { description: refused } : null),
        ...handoverDiscard(),
      });
    } catch (err) {
      const fallback = outlookTarget
        ? mailSay("couldNotDraftInOutlook")
        : mailSay("couldNotOpenOutlook");
      /*
        Tauri refuses with a string, not an Error.

        Reading `.message` off it and falling back to a sentence of our own
        threw away the only line that said what was wrong — "command not
        found", when the window is older than the command it is calling.
      */
      const said =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "";
      toast.error(said.trim() || fallback);
    } finally {
      setHandingOver(false);
    }
  }, [
    account,
    attachItems,
    attachmentPayload,
    attachmentsReady,
    ccList,
    fromAccount,
    outlookTarget,
    outlookElsewhere,
    handingOver,
    historyAppendix,
    includeSignature,
    signatureHtml,
    quoteMessageId,
    quotePayload,
    reply,
    replyText,
    thread,
    threadId,
    toList,
    // A forward hands over as a forward — without these the callback keeps
    // the first render's answer and sends a reply's subject either way.
    forwarding,
    forwardSource,
    outgoingSubject,
    handoverDiscard,
    // The signature that is taken off the end of the message. It loads after
    // the first render, and the reader can change it while the composer is
    // open.
    signature,
  ]);

  return { handingOver, openInOutlook };
}
