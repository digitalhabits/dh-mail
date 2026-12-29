"use client";

/*
 * Part of ThreadPane's markup, moved out of ThreadPane.tsx.
 *
 * Each component takes the pane's model (`m`, from useThreadPane) and reads the
 * names it needs from it. Values the pane works out after its early
 * returns come in as props. The JSX is ThreadPane's own, word for word.
 */

import { MailErrorBoundary } from "@/components/mail/MailErrorBoundary";
import { titleBoxStyle, useTitleFit } from "@/components/mail/title-fit";
import {
  OUTLINE_READER_ROOM,
  ThreadOutline,
  ThreadOutlineToggle,
  mergeOutline,
  outlineWanted,
  useOutlineItems,
  useThreadOutlineShown,
} from "@/components/mail/thread-outline";
import { ChangeTimeMenu } from "@/components/mail/ScheduledMessageView";
import { ScheduledActions } from "@/components/mail/scheduled-actions";
import { ownMailIdentity } from "@/lib/own-addresses";
import * as React from "react";
import { Archive, ArchiveRestore, BellRing, ChevronDown, Clock, Forward, Loader2, Pin, Printer, Reply, ReplyAll, ShieldCheck, Trash2, X } from "lucide-react";
import { openThreadFullWindow } from "@/components/mail/thread-full-window";
import { useReplyTrayDrag } from "@/components/mail/reply-tray-drag";
import { TrashForeverIcon } from "@/components/mail/TrashForeverIcon";

import { TeamThreadControl, ThreadAssistMenu, ThreadCommentButton, ThreadDiaryDialog, TriageBanner, useAccountAssist } from "@/components/mail/team-layer";
import { AnswerLinkLines, useAnswerLinks } from "@/components/mail/thread-answer-links";
import { ThreadForwardStrip } from "@/components/mail/thread-forward-mark";
import { MailDotIcon } from "@/components/mail/MailDotIcon";
import {
  SettingsDialog,
  settingsSecondaryButton,
} from "@/components/mail/settings-ui";
import { EmailHtmlView } from "@/components/mail/EmailHtmlView";
import { ThreadAttachmentsRollup } from "@/components/mail/MailAttachments";
import { MailBubble, messageSnippet } from "@/components/mail/MailBubble";
import { ThreadOutboxBubbles } from "@/components/mail/ThreadOutboxBubbles";
import { collectRefusedOutboxRfcIds, filterRefusedPhantomMessages } from "@/components/mail/thread-messages";
import { formatShortcut } from "@/lib/mail/shortcuts";
import { sourceSubjectOf } from "@/lib/mail/forwarded-message";
import { MoveToFolderMenu } from "@/components/mail/MoveToFolderMenu";
import { oneInvitePerMessage } from "@/lib/mail/ics";
import { replySignatureSettings, SignatureDialog } from "@/components/mail/SignatureDialog";
import {
  formatSnoozeWakeLabel,
  SnoozeMenu,
} from "@/components/mail/SnoozeMenu";
import { isInteractiveDoubleClickTarget } from "@/components/mail/use-mail-layout";
import { EmojiReactionButton } from "@/components/ui/EmojiPicker";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { MailPopoverContent } from "@/components/mail/MailPopoverContent";
import { partJumpLabel, type MailChatPartSummary } from "@/lib/mail/chat-types";
import { messageStamp, timeOfDay } from "@/lib/mail/date-format";
import { mailHasTeamRecords } from "@/lib/mail/product-flavor";
import { cn } from "@/lib/utils";
import { ThreadParticipants, participantsWithAddresses } from "@/components/mail/ThreadParticipants";
import { ThreadToolbarOverflow } from "@/components/mail/ThreadToolbarOverflow";
import { PauseWatchBanner } from "@/components/mail/pause-watch-banner";
import type { WindowStripParts } from "@/components/mail/thread-full-window-bar";
import { ThreadReaderAction, ThreadZoom } from "@/components/mail/thread-strip-groups";
import { ThreadAction } from "@/components/mail/ThreadAction";
import { DayHeading, PartSeam } from "@/components/mail/ThreadStreamMarks";
import { circleActionClass, threadActionClass, threadActionIconClass, threadActionSecondaryClass } from "@/components/mail/thread-pane-classes";
import type { MailChatRef } from "@/lib/mail/chat-types";
import type { MailThreadDetail } from "@/lib/mail/types";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";

/** Questions over the whole reader: a file that was mentioned and not attached, discarding a draft, the signature, and a diary entry. */
export function ThreadPaneDialogs({
  m,

}: {
  m: ThreadPaneModel;

}) {
  const {
    account,
    accounts,
    clearForgottenAttachment,
    closeDiaryProposal,
    confirmDiscard,
    diaryProposal,
    discardComposer,
    forgottenAttachment,
    forwarding,
    fromAccount,
    send,
    setConfirmDiscard,
    setSigDialogOpen,
    setSigSettings,
    sigDialogOpen,
    t,
    threadId,
    onTrash,
  } = m;
  // Delete asked, not Escape: the conversation goes with the draft.
  const andTrash = confirmDiscard === "andTrash";
  return (
    <>
      {/* Over the whole reader, because it is a question about the whole
          draft. In the corner of the footer row it read as one more
          control among the buttons that write the message, which is the
          opposite of what a last chance should look like. */}
      {forgottenAttachment ? (
        <SettingsDialog
          title={t("attachmentReminderAsk")}
          width="w-[400px]"
          bare
          onClose={clearForgottenAttachment}
          footer={
            <>
              <button
                type="button"
                className={settingsSecondaryButton}
                onClick={clearForgottenAttachment}
              >
                {t("attachmentReminderBack")}
              </button>
              {/* Focused, so Enter sends: somebody who meant it should not
                  have to reach for the mouse to say so. */}
              <button
                type="button"
                autoFocus
                className="rounded-control bg-teal-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-800"
                onClick={() => {
                  const held = forgottenAttachment;
                  clearForgottenAttachment();
                  void send(held?.sendAt, held?.extras, true);
                }}
              >
                {t("attachmentReminderSend")}
              </button>
            </>
          }
        >
          <p className="text-sm text-stone-600">
            {t("attachmentReminderBody")}
          </p>
        </SettingsDialog>
      ) : null}
      {confirmDiscard ? (
        <SettingsDialog
          title={t(
            andTrash ? "discardAndDeleteAsk" : forwarding ? "discardForwardAsk" : "discardDraftAsk"
          )}
          width="w-[400px]"
          bare
          onClose={() => setConfirmDiscard(false)}
          footer={
            <>
              {/* Asked by Delete, the focus starts here instead: Backspace
                  can reach the list from a reply whose focus slipped, and
                  Return straight after it must not take the conversation. */}
              <button
                type="button"
                autoFocus={andTrash}
                className={settingsSecondaryButton}
                onClick={() => setConfirmDiscard(false)}
              >
                {t("keepDraft")}
              </button>
              {/* Focused on arrival, so Enter answers the question the way
                  it answers every other dialog — and so the keys go to the
                  dialog rather than into the draft behind it. Discarding
                  can be taken back for as long as the toast stands; the
                  half-written reply this interrupts cannot. */}
              <button
                type="button"
                autoFocus={!andTrash}
                className="rounded-control bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
                onClick={() => {
                  setConfirmDiscard(false);
                  discardComposer();
                  if (andTrash) onTrash({ account, threadId });
                }}
              >
                {t(andTrash ? "discardAndDelete" : "discard")}
              </button>
            </>
          }
        >
          <p className="text-sm text-stone-600">
            {t(andTrash ? "discardAndDeleteExplain" : "unsentWillBeDeleted")}
          </p>
        </SettingsDialog>
      ) : null}
      <SignatureDialog
        open={sigDialogOpen}
        accounts={accounts}
        onClose={() => setSigDialogOpen(false)}
        onSaved={(savedAccount, settings) => {
          if (savedAccount === fromAccount) setSigSettings(replySignatureSettings(settings));
        }}
      />
      {diaryProposal ? (
        <ThreadDiaryDialog
          proposal={diaryProposal}
          onClose={closeDiaryProposal}
        />
      ) : null}
    </>
  );
}

/** Reply, Reply all and Forward, under the thread while nothing is being written. */
export function ReplyButtons({
  m,
  showReplyAll,
}: {
  m: ThreadPaneModel;
  showReplyAll: boolean;
}) {
  const {
    compactThreadActions,
    mode,
    popoutOpen,
    sendQuickReply,
    sending,
    shortcuts,
    startForward,
    startReply,
    t,
  } = m;
  const drag = useReplyTrayDrag();
  return (
    <>
      {!mode && !popoutOpen ? (
        /**
         * One row, whatever the pane is doing, floating over the end of the
         * thread in a frosted tray. It is not a band across the whole pane,
         * because a band takes its height from the mail being read. The thread keeps
         * room at its end (`REPLY_TRAY_ROOM`) so the tray never covers the
         * last lines. It can be dragged anywhere over the thread
         * (reply-tray-drag).
         *
         * Four words and their icons need about 480px. Below that they wrap:
         * a second row of buttons appears under the first and pushes itself
         * off the bottom of the pane.
         *
         * What goes is the words on the other three. Reply is the one
         * pressed nearly every time, so it keeps its own: an icon on its
         * own is a thing to be worked out, and the commonest action in the
         * app should never be that. The rest become what a toolbar is
         * anyway — an icon with a name on hover.
         */
        <div
          data-reply-tray
          style={drag.style}
          onPointerDown={drag.onPointerDown}
          onClickCapture={drag.onClickCapture}
          onDoubleClick={drag.onDoubleClick}
          className={cn(
            "mail-thread-reply-tray absolute bottom-4 z-10 flex touch-none select-none items-center rounded-full border border-[var(--mail-thread-chrome-line)] bg-[color-mix(in_srgb,var(--mail-thread)_78%,transparent)] p-1.5 shadow-lg backdrop-blur-md",
            compactThreadActions ? "right-3 gap-1.5" : "right-6 gap-2",
            drag.dragging ? "cursor-grabbing shadow-xl" : "cursor-grab [&_button]:cursor-pointer"
          )}
        >
          <button
            type="button"
            title={`${t("actionReply")} (${formatShortcut(shortcuts.reply)})`}
            /* The same class as its neighbours. With `mail-light-surface`
               written out, it stays a white slab on a dark pane while Reply
               all and Forward beside it take the theme. There is no email in this
               button; it is our own word on our own chrome. */
            className={threadActionClass}
            onClick={() => startReply(false)}
          >
            <Reply className="h-4 w-4" />
            {t("actionReply")}
          </button>
          {showReplyAll ? (
            <button
              type="button"
              title={`${t("actionReplyAll")} (${formatShortcut(
                shortcuts.replyAll
              )})`}
              aria-label={t("actionReplyAll")}
              className={cn(
                threadActionSecondaryClass,
                compactThreadActions && circleActionClass
              )}
              onClick={() => startReply(true)}
            >
              <ReplyAll className="h-4 w-4" />
              {compactThreadActions ? null : t("actionReplyAll")}
            </button>
          ) : null}
          <button
            type="button"
            title={`${t("actionForward")} (${formatShortcut(
              shortcuts.forward
            )})`}
            aria-label={t("actionForward")}
            className={cn(
              threadActionSecondaryClass,
              compactThreadActions && circleActionClass
            )}
            onClick={startForward}
          >
            <Forward className="h-4 w-4" />
            {compactThreadActions ? null : t("actionForward")}
          </button>
          <EmojiReactionButton
            disabled={sending}
            className={cn(threadActionIconClass, "[&_svg]:h-5 [&_svg]:w-5")}
            onPick={(emoji) => void sendQuickReply(emoji)}
          />
          {/* A comment for the team: last, and as quiet as the emoji button. */}
          {mailHasTeamRecords() && !m.floating ? (
            <ThreadCommentButton
              account={m.account}
              threadId={m.threadId}
              className={cn(threadActionIconClass, "[&_svg]:h-5 [&_svg]:w-5")}
            />
          ) : null}
        </div>
      ) : null}

    </>
  );
}

/** Room at the end of the thread for the reply tray floating over it. */
const REPLY_TRAY_ROOM = "pb-24";
/** Air at the end above the reply, which stands under the thread. */
const COMPOSER_ROOM = "pb-5";

/** The thread's messages, as bubbles or as mail, with the marks between them. */
export function ThreadMessages({
  m,
  chat,
  jumpToPart,
  thread,
}: {
  m: ThreadPaneModel;
  chat: MailChatRef | undefined;
  jumpToPart: (p: MailChatPartSummary) => void;
  /** The thread, which the pane has made sure is there. */
  thread: MailThreadDetail;
}) {
  const {
    account,
    actOnScheduled,
    actOnThreadOutbox,
    awayFromLatest,
    bubbleActions,
    cancelOutboxSend,
    canLoadOlderAcrossParts,
    chatParts,
    confirmingIds,
    editOutboxSend,
    editScheduled,
    editThreadOutbox,
    floating,
    goToLatestMessage,
    headHasOlderInPart,
    highlightMessageId,
    focusMessageId,
    searchTerms,
    inPeople,
    loadNewerMessages,
    loadOlderMessages,
    loadingNewer,
    loadingOlder,
    metaById,
    earlierBySender,
    newDayIds,
    olderParts,
    outbox,
    replyFocus,
    replyFocusSliding,
    retryOutboxSend,
    scheduled,
    setAttachmentPreview,
    setScrollNode,
    t,
    threadOutbox,
    zoom,
  } = m;
  const visibleMessages = React.useMemo(
    () => filterRefusedPhantomMessages(thread.messages, collectRefusedOutboxRfcIds(outbox, threadOutbox)),
    [thread.messages, outbox, threadOutbox]
  );
  // The outline rail, for a thread that does not fit (thread-outline.tsx).
  // It shows the whole thread: when more exists than is loaded, its list
  // comes from a light request of its own, merged with what is loaded.
  const loadedMessages = React.useMemo(
    () => [...olderParts.flatMap((part) => part.messages), ...visibleMessages],
    [olderParts, visibleMessages]
  );
  const moreThanLoaded =
    thread.hasOlder ||
    Boolean(olderParts[0]?.hasOlder) ||
    thread.hasNewer ||
    (thread.totalMessageCount ?? 0) > loadedMessages.length;
  const outlineItems = useOutlineItems(
    thread.account,
    thread.threadId,
    // The thread's newest, not the window's: a jump into older mail must
    // not count as a new message and read the outline again.
    m.newestKnown?.id ?? thread.messages.at(-1)?.id,
    moreThanLoaded
  );
  const outlineMessages = React.useMemo(
    () => mergeOutline(loadedMessages, outlineItems),
    [loadedMessages, outlineItems]
  );
  const outlineShown = useThreadOutlineShown(
    outlineWanted(m.threadOverflows, outlineMessages.length)
  );
  const answerLinks = useAnswerLinks(thread.account, thread.threadId, m.newestKnown?.id ?? thread.messages.at(-1)?.id);
  return (
    <>
      {!floating ? (
        /* The stream, and the way back down to the end of it laid over the
           bottom of the stream rather than under it — a row of its own
           would push the composer down every time somebody scrolled.

           Mounted through reply focus, not re-created after it. If it
           unmounts while the composer has the pane, the remade stream
           comes back scrolled to wherever a fresh one lands. The reader
           leaves writing at the end of the thread and comes back to the
           top of it. So while the composer has the pane the stream stands
           out of the flow, absolute at the same rect, covered and
           untouched — so the scroll is not restored, because it was never
           lost. */
        <div
          className="relative flex min-h-0 flex-1 flex-col"
          style={
            replyFocus && !replyFocusSliding
              ? { position: "absolute", inset: 0 }
              : undefined
          }
        >
        <div
          ref={setScrollNode}
          data-thread-scroller
          /* Less above than below: the first thing in the stream is nearly
             always a day heading, which brings its own space, and the two
             together left a hole under the subject. */
          className={cn(
            "min-h-0 flex-1 overflow-y-auto overscroll-none bg-[var(--mail-thread)] px-4 pt-2",
            !m.mode && !m.popoutOpen ? REPLY_TRAY_ROOM : COMPOSER_ROOM,
            outlineShown && OUTLINE_READER_ROOM
          )}
        >
          <div className="mail-thread-column flex flex-col gap-4" style={{ zoom }}>
            {/* Where this thread stands in the ranked list, when it is in it
                (the organization's build). */}
            <TriageBanner account={account} threadId={thread.threadId} />
            {headHasOlderInPart || canLoadOlderAcrossParts || loadingOlder ? (
              <div className="flex justify-center py-1">
                {loadingOlder ? (
                  <Loader2 className="h-4 w-4 animate-spin text-stone-400" />
                ) : (
                  <button
                    type="button"
                    className="text-[11px] font-medium text-stone-400 hover:text-stone-600"
                    onClick={() => void loadOlderMessages()}
                  >
                    {t("loadEarlier")}
                  </button>
                )}
              </div>
            ) : null}
            {olderParts.map((part, i) => {
              const nextPartIndex =
                olderParts[i + 1]?.partIndex ?? chat?.partIndex;
              return (
                <React.Fragment key={`part-${part.partIndex}`}>
                  {part.messages.map((m) => (
                    <React.Fragment key={`day-${m.id}`}>
                    {newDayIds.has(m.id) ? (
                      <DayHeading iso={m.sentAt} />
                    ) : null}
                    <div
                      key={m.id}
                      data-mail-bubble="1"
                      data-message-id={m.id}
                      className={cn(
                        "min-w-0",
                        highlightMessageId === m.id &&
                          "mail-search-hit rounded-surface"
                      )}
                    >
                      <MailErrorBoundary part="message">
                        <MailBubble
                          message={m}
                          account={m.account ?? account}
                          subject={sourceSubjectOf(m, thread.subject)}
                          defaultAllowImages={inPeople}
                          zoom={zoom}
                          meta={metaById.get(m.id)}
                          earlierFromSender={earlierBySender.get(m.id)}
                          timeLabel={timeOfDay(m.sentAt)}
                          highlight={m.id === focusMessageId ? searchTerms : undefined}
                          {...bubbleActions(m)}
                          onPreviewAttachment={(attachment) =>
                            setAttachmentPreview({
                              messageId: m.id,
                              attachment,
                            })
                          }
                        />
                      </MailErrorBoundary>
                    </div>
                    </React.Fragment>
                  ))}
                  {nextPartIndex != null ? (
                    <PartSeam
                      onView={() => {
                        const earlier = chatParts.find(
                          (p) => p.partIndex === part.partIndex
                        );
                        if (earlier) jumpToPart(earlier);
                      }}
                    />
                  ) : null}
                </React.Fragment>
              );
            })}
            {chat &&
            chat.partIndex > 1 &&
            olderParts.length === 0 &&
            chatParts.some((p) => p.partIndex < chat.partIndex) ? (
              <PartSeam
                onView={() => {
                  const earlier = [...chatParts]
                    .filter((p) => p.partIndex < chat.partIndex)
                    .sort((a, b) => b.partIndex - a.partIndex)[0];
                  if (earlier) jumpToPart(earlier);
                }}
              />
            ) : null}
            {!thread.hasOlder ? (
              <AnswerLinkLines account={thread.account} links={answerLinks.filter((l) => l.direction === "answers")} t={t} />
            ) : null}
            {visibleMessages.map((m) => {
              const outboxEntry = outbox[m.id];
              const outboxStatus = outboxEntry?.status;
              const actionableOutbox =
                outboxStatus === "failed" ||
                outboxStatus === "unconfirmed" ||
                outboxStatus === "waiting" ||
                outboxStatus === "stuck";
              return (
                <React.Fragment key={`day-${m.id}`}>
                {newDayIds.has(m.id) ? <DayHeading iso={m.sentAt} /> : null}
                <div
                  key={m.id}
                  data-mail-bubble="1"
                  data-message-id={m.id}
                  className={cn(
                    "min-w-0",
                    highlightMessageId === m.id && "mail-search-hit rounded-surface",
                    confirmingIds.has(m.id) && "mail-sent-confirm"
                  )}
                >
                  <MailErrorBoundary part="message">
                    <MailBubble
                      message={m}
                      account={m.account ?? account}
                      subject={sourceSubjectOf(m, thread.subject)}
                      defaultAllowImages={inPeople}
                      sendStatus={outboxStatus}
                      sendError={outboxEntry?.error}
                      zoom={zoom}
                      meta={metaById.get(m.id)}
                      earlierFromSender={earlierBySender.get(m.id)}
                      timeLabel={timeOfDay(m.sentAt)}
                      highlight={m.id === focusMessageId ? searchTerms : undefined}
                      onRetrySend={
                        actionableOutbox ? () => retryOutboxSend(m.id) : undefined
                      }
                      onEditSend={
                        actionableOutbox ? () => editOutboxSend(m.id) : undefined
                      }
                      onCancelSend={
                        actionableOutbox ? () => cancelOutboxSend(m.id) : undefined
                      }
                      {...bubbleActions(m)}
                      onPreviewAttachment={(attachment) =>
                        setAttachmentPreview({ messageId: m.id, attachment })
                      }
                    />
                  </MailErrorBoundary>
                </div>
                </React.Fragment>
              );
            })}
            {/* Persistent outbox messages for this thread (survive switching threads,
                closing the laptop, or restarting Mail). Deduplicated against any
                in-memory local bubble or synced provider message by outboxId / RFC Message-ID. */}
            <ThreadOutboxBubbles
              threadOutbox={threadOutbox}
              outbox={outbox}
              threadMessages={visibleMessages}
              threadSubject={thread.subject}
              inPeople={inPeople}
              zoom={zoom}
              actOnThreadOutbox={actOnThreadOutbox}
              editThreadOutbox={editThreadOutbox}
            />
            {!thread.hasNewer ? (
              <AnswerLinkLines account={thread.account} links={answerLinks.filter((l) => l.direction === "answeredBy")} t={t} />
            ) : null}
            {/* Held, not sent: your bubble's blue in full inside a strong
                dashed blue edge, as the Scheduled page draws it, with its
                time in bold blue (2026-10-31). */}
            {scheduled.map((held) => (
              <div key={held.id} className="flex flex-col items-end gap-1 py-1">
                <div className="w-full max-w-[85%] self-end rounded-surface rounded-br-md border-2 border-dashed border-[var(--mail-compose-edge-focus)] bg-[var(--mail-bubble-own)] px-3.5 py-2.5">
                  <p className="whitespace-pre-wrap break-words text-[15px] text-stone-800">
                    {held.bodyText}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1.5 pr-1 pt-0.5 text-[13px] text-stone-500">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--mail-own-ink)]">
                    <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    {t("sendsWhen", { when: formatSnoozeWakeLabel(held.sendAt) })}
                  </span>
                  {held.cancellable === false ? (
                    <span>{t("heldCannotCancel")}</span>
                  ) : (
                    <ScheduledActions
                      look="links"
                      onDelete={() => void actOnScheduled(held.id, "delete")}
                      onUnschedule={() => void actOnScheduled(held.id, "unschedule")}
                      onEdit={() => void editScheduled(held)}
                      onSendNow={() => void actOnScheduled(held.id, "sendNow")}
                      changeTime={
                        held.reschedulable ? (
                          <ChangeTimeMenu
                            account={held.account}
                            onPick={(iso) => void actOnScheduled(held.id, "reschedule", iso)}
                          />
                        ) : undefined
                      }
                    />
                  )}
                </div>
              </div>
            ))}
            {thread.hasNewer || loadingNewer ? (
              <div className="flex justify-center py-1">
                {loadingNewer ? (
                  <Loader2 className="h-4 w-4 animate-spin text-stone-400" />
                ) : (
                  <button
                    type="button"
                    className="text-[11px] font-medium text-stone-400 hover:text-stone-600"
                    onClick={() => void loadNewerMessages()}
                  >
                    {t("loadNewer")}
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </div>
        <ThreadOutline
          node={m.streamNode}
          messages={outlineMessages}
          shown={outlineShown}
          onLoad={(id) => void m.goToMessage(id)}
        />
        <button
          type="button"
          aria-label={t("goToLatest")}
          title={t("goToLatest")}
          /* Kept in the tree and faded, so it arrives and leaves quietly.
             `pointer-events-none` while it is invisible, or it would go on
             taking clicks meant for the message under it. */
          className={cn(
            /* Above the actions that appear beside a message on hover.
               They share this corner when the last message is the one
               under the pointer, and this is the one being aimed at. */
            "absolute right-5 z-30 flex h-9 w-9 items-center justify-center rounded-full",
            // Over the reply tray while it floats in the same corner.
            !m.mode && !m.popoutOpen ? "bottom-24" : "bottom-4",
            "border border-stone-200 bg-white text-stone-600 shadow-md",
            "transition-opacity hover:bg-stone-50 hover:text-stone-900",
            /* Scrolled up, or looking at a window that does not reach the
               end of the thread. The second is how the start of a long
               thread looks: at the bottom of that page, with the newest
               message still hundreds of messages away. */
            awayFromLatest || thread.hasNewer
              ? "opacity-100"
              : "pointer-events-none opacity-0"
          )}
          onClick={() => void goToLatestMessage()}
        >
          <ChevronDown className="h-5 w-5" aria-hidden />
        </button>
        </div>
      ) : null}
    </>
  );
}

/** The thread's header: its subject and people, and the toolbar of actions. */
export function ThreadHeader({
  m,
  oneMailbox,
  toolbarLead,
  chat,
  dateRange,
  headerTitle,
  jumpToPart,
  threadOthers,
  totalMessageCount,
  thread,
  inWindow,
}: {
  m: ThreadPaneModel;
  /** One mailbox's tab is chosen: the people line says "You". */
  oneMailbox?: boolean;
  toolbarLead?: React.ReactNode;
  /** Over the whole window (thread-full-window-bar); null in the pane. */
  inWindow?: WindowStripParts | null;
  chat: MailChatRef | undefined;
  dateRange: string;
  headerTitle: string;
  jumpToPart: (p: MailChatPartSummary) => void;
  threadOthers: { email: string; name?: string; }[];
  totalMessageCount: number;
  /** The thread, which the pane has made sure is there. */
  thread: MailThreadDetail;
}) {
  const {
    floating,
    onToggleFocus,
  } = m;
  return (
    <>
      {!floating ? (
      <div
        onDoubleClick={(e) => {
          if (inWindow || isInteractiveDoubleClickTarget(e.target)) return;
          onToggleFocus?.();
        }}
      >
        {/* Cream action strip. Slightly tighter than the New email row.
            Pull left over the w-2 resize gutter so cream meets the list
            border — only this band, not the full-height sidebar chrome. */}
        <ThreadActionStrip
          m={m}
          lead={toolbarLead}
          thread={thread}
          span={<ThreadSpan m={m} dateRange={dateRange} totalMessageCount={totalMessageCount} />}
          inWindow={inWindow}
        />
        {/* The subject stays while the thread moves under it, and says so
            with a shadow rather than a rule. It reaches about ten pixels
            down: enough to lift the header off what is scrolling beneath,
            not so far that it reads as a bar of its own.

            `relative z-10` is what makes it visible at all — the stream is
            painted after this in the document, so without a layer to sit
            on, the shadow would land under it.

            Pulled left over the w-2 resize gutter, the same as the cream
            strip above it, so the shadow reaches the mail list instead of
            stopping eight pixels short of it. pl-6 is 16px into the pane
            after the pull: the subject starts at the left edge of the
            message cards under it (the stream's px-4). */}
        <ThreadTitleBlock
          m={m}
          oneMailbox={oneMailbox}
          chat={chat}
          headerTitle={headerTitle}
          jumpToPart={jumpToPart}
          threadOthers={threadOthers}
          thread={thread}
          inWindow={Boolean(inWindow)}
        />
        <ThreadForwardStrip account={thread.account} threadId={thread.threadId} />
      </div>
      ) : null}
    </>
  );
}

/**
 * How long the thread is and when it ran: "14 messages · 8 Nov – 12 Feb",
 * in the action strip beside the thread's files.
 */
function ThreadSpan({
  m,
  dateRange,
  totalMessageCount,
}: {
  m: ThreadPaneModel;
  dateRange: string;
  totalMessageCount: number;
}) {
  const {
    firstMessage,
    firstPeekAllowImages,
    firstPeekHtml,
    firstPeekOpen,
    goToFirstMessage,
    latestId,
    loadingToStart,
    setFirstPeekOpen,
    t,
    threadOverflows,
  } = m;
  /*
    Where the thread began, for a thread long enough to have lost
    its beginning off the top. It reads the first message rather
    than describing it, because "what was this about" is answered by
    the words and not by a date.

    Not on a thread of one message. A long single message overflows
    too, but its beginning is the top of the message the reader is
    already looking at, and where it started says nothing about a mail
    nobody has answered. The first message is the newest one when
    their ids agree — across a chat's rotated parts, they will not.

    It is the dates in the line, not a button of its own: "8 Nov –
    12 Feb" already says when it started, and a pill saying it again
    was one more thing in the heading.
  */
  const startPeek = threadOverflows && firstMessage && firstMessage.id !== latestId ? (
    <Popover
      open={firstPeekOpen}
      onOpenChange={setFirstPeekOpen}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={t("threadStarted")}
          className="underline decoration-dotted underline-offset-2 hover:text-[var(--mail-thread-fg)]"
        >
          {dateRange}
        </button>
      </PopoverTrigger>
      <MailPopoverContent
        align="end"
        className="w-[420px] max-w-[80vw] p-0"
      >
        <div className="flex items-start justify-between gap-3 px-3.5 pt-3">
          <div className="min-w-0 text-xs text-stone-500">
            {/* Opened from the dates, it says what it is: the thread's start. */}
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-stone-400">
              {t("threadFirstMessage")}
            </p>
            <p className="truncate">
              <span className="text-stone-400">
                {t("fieldFromColon")}{" "}
              </span>
              <span className="font-semibold text-stone-800">
                {firstMessage.fromEmail || firstMessage.fromName}
              </span>
            </p>
            {firstMessage.toEmails?.length ? (
              <p className="truncate">
                <span className="text-stone-400">To: </span>
                {firstMessage.toEmails.join(", ")}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            aria-label={t("close")}
            className="-mr-1 shrink-0 rounded p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
            onClick={() => setFirstPeekOpen(false)}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        {/*
          Six lines high, and the rest scrolls. This is a peek, and a
          first message long enough to fill the pane would put the way
          back to the thread off the bottom of it.

          The frame is the one the thread reads with, so a link is a
          link here too, and a picture at the head of a message is a
          picture — capped at 72px, which is a thumbnail, because a
          screenshot at its own height is six lines of screenshot.
          `mail-bubble-surface`: the mail inside is dark on white,
          the same island the bubbles are.
        */}
        {firstPeekHtml ? (
          /* No padding of our own: the frame carries 14px of its
             own, which is exactly where the From line above and
             the buttons below sit. */
          <div className="mail-bubble-surface mt-1 max-h-[8.5rem] overflow-y-auto">
            <EmailHtmlView
              html={firstPeekHtml}
              inlineImages={firstMessage.inlineImages}
              allowImages={firstPeekAllowImages}
              imageMaxHeight={72}
            />
          </div>
        ) : (
          <p className="mt-2 max-h-[8.5rem] overflow-y-auto px-3.5 text-sm leading-relaxed text-stone-800">
            {messageSnippet(firstMessage) || "(no text)"}
          </p>
        )}
        <div className="mt-2 flex items-center justify-between gap-3 px-3.5 pb-3">
          {/* The peek stays up until the jump lands. Closing it
              first left the reader looking at an unchanged thread
              while a page was fetched, with nothing to say so. */}
          <button
            type="button"
            disabled={loadingToStart}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-teal-700 hover:underline disabled:opacity-60 disabled:hover:no-underline"
            onClick={() => void goToFirstMessage()}
          >
            {loadingToStart ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("goingToFirst")}
              </>
            ) : (
              t("goToThisMessage")
            )}
          </button>
          <span className="shrink-0 text-xs text-stone-400">
            {messageStamp(firstMessage.sentAt)}
          </span>
        </div>
      </MailPopoverContent>
    </Popover>
  ) : null;
  return (
    <span className="mail-chrome-strip shrink-0 whitespace-nowrap text-xs text-[var(--mail-thread-meta)]">
      {totalMessageCount === 1
        ? t("threadMessageOne")
        : t("threadMessageMany", { count: totalMessageCount })}{" "}
      · {startPeek ?? dateRange}
    </span>
  );
}

/**
 * The thread's heading under the action strip: the subject, the people and
 * dates, and a chat's parts.
 */
function ThreadTitleBlock({
  m,
  oneMailbox,
  chat,
  headerTitle,
  jumpToPart,
  threadOthers,
  thread,
  inWindow,
}: {
  m: ThreadPaneModel;
  oneMailbox?: boolean;
  chat: MailChatRef | undefined;
  headerTitle: string;
  jumpToPart: (p: MailChatPartSummary) => void;
  threadOthers: { email: string; name?: string; }[];
  thread: MailThreadDetail;
  /** Over the whole window: in line with the column of messages (mail.css). */
  inWindow?: boolean;
}) {
  const {
    account,
    accounts,
    chatParts,
    partMenuOpen,
    setPartMenuOpen,
    t,
    toggleWatchWhilePaused,
    watchedWhilePaused,
  } = m;
  // The subject's size: large when it fits, smaller, then two lines.
  const titleRef = React.useRef<HTMLHeadingElement | null>(null);
  const titleFit = useTitleFit(titleRef, headerTitle);
  const twoLines = titleFit.lines === 2;
  return (
    // 14px at the right, as the strip above: the people end where the
    // strip's last button does, over the outline rail's blue ticks.
    // 8px over the row and 8.5px under it: the line under the subject
    // meets the line under the list's filters (both end 138px down in the
    // demo).
    <div
      className={cn(
        "mail-thread-header relative z-10 min-w-0 border-b border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread-chrome)] pb-[8.5px] pr-[14px] pt-2",
        inWindow ? "" : "-ml-2 w-[calc(100%+0.5rem)] pl-6"
      )}
    >
      {/* The subject and the people share a baseline, and the row is set so
          that baseline is the one the list's filter labels (All, Other and
          the rest) stand on beside it: 126px down in the demo. */}
      {/* Two lines of subject fill the band themselves, so they are not
          moved down to the filters' line. */}
      <div className={cn("flex items-baseline gap-4", twoLines ? "translate-y-0" : "translate-y-[5px]")}>
        <h2
          ref={titleRef}
          // The one bold heading: the subject is what the reader is reading.
          // Its size comes from title-fit: 26, 20 or 17px, or two lines.
          className={cn(
            "min-w-0 flex-1 font-serif !font-bold text-stone-900",
            twoLines ? "line-clamp-2 break-words" : "truncate"
          )}
          style={titleBoxStyle(titleFit)}
          title={headerTitle}
        >
          {headerTitle}
        </h2>
        {watchedWhilePaused ? (
          <PauseWatchBanner compact={m.compactThreadActions || m.tightToolbar} label={m.watchBannerLabel} onStop={toggleWatchWhilePaused} />
        ) : null}
        {/* Its own colour, because the two themes want two answers —
            see `--mail-thread-meta`. Small type on cream needs the
            contrast; the same step on navy would make this line as loud
            as the subject above it. */}
        {/*
          Right of the subject, on its line. The people are one name and
          a count now, so the subject has the rest of the line. They take
          no more than half of it; past that, the name gives way.
        */}
        <p className="max-w-[50%] shrink-0 truncate text-[13px] text-[var(--mail-thread-meta)]">
          <ThreadParticipants
            people={participantsWithAddresses(thread.messages, [account, ...accounts, ...ownMailIdentity().addresses], account, oneMailbox)}
            others={threadOthers}
            leadEmail={thread.messages[0]?.fromEmail}
            // The count and the dates are in the strip above, by the files.
            meta={null}
          />
          {chatParts.length > 1 ? (
            <>
              <span aria-hidden>·</span>
              <Popover open={partMenuOpen} onOpenChange={setPartMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 font-medium text-stone-700 hover:text-stone-900"
                  >
                    {t("earlier")}
                    <ChevronDown className="h-3 w-3" />
                  </button>
                </PopoverTrigger>
                <MailPopoverContent align="start" className="w-56 p-1">
                  {[...chatParts].reverse().map((p) => (
                    <button
                      key={p.partIndex}
                      type="button"
                      className={cn(
                        "flex w-full rounded-inner px-2.5 py-1.5 text-left text-sm hover:bg-stone-100",
                        p.partIndex === chat?.partIndex
                          ? "font-semibold text-stone-900"
                          : "text-stone-700"
                      )}
                      onClick={() => {
                        setPartMenuOpen(false);
                        jumpToPart(p);
                      }}
                    >
                      {partJumpLabel(p, chat?.partIndex ?? p.partIndex)}
                    </button>
                  ))}
                </MailPopoverContent>
              </Popover>
            </>
          ) : null}
        </p>
      </div>
    </div>
  );
}

/**
 * The strip of actions above an open thread: Read, Snooze, Archive,
 * Delete and the rest, with the ones that do not fit behind the
 * ellipsis.
 */
function ThreadActionStrip({
  m,
  lead,
  thread,
  span,
  inWindow,
}: {
  m: ThreadPaneModel;
  /**
   * Over the whole window: Back first, the Reader's text size beside the
   * "…", and the thread's place in the list at the end.
   */
  inWindow?: WindowStripParts | null;
  /** First in the row, with a rule after it: the way back to a list. */
  lead?: React.ReactNode;
  thread: MailThreadDetail;
  /** How many messages and when, beside the thread's files. */
  span?: React.ReactNode;
}) {
  const {
    account,
    canWatchWhilePaused,
    diaryBusy,
    folders,
    fromDrafts,
    here,
    hidden,
    inJunk,
    inTrash,
    moveMenuSignal,
    onArchive,
    onCancelSnooze,
    onDeleteForever,
    onJunk,
    onMoveToFolder,
    onMoveToInbox,
    onNotJunk,
    onRestore,
    onSnooze,
    onTogglePin,
    onToggleUnread,
    onTrash,
    pinned,
    printThread,
    proposeDiaryFromThread,
    requestDiscard,
    setToolbarRowNode,
    shortcuts,
    snoozeMenuSignal,
    snoozedUntil,
    t,
    threadId,
    tightToolbar,
    toggleWatchWhilePaused,
    unread,
    updateRecordsFromThread,
    updatingRecords,
    watchedWhilePaused,
  } = m;
  // Off for a mailbox whose owner keeps it private (Settings → Accounts).
  const assistOn = useAccountAssist(account);
  return (
    // 5px over a 38px row: the buttons stand 2px above the account tabs'
    // middle, and the line under them meets the foot of the tabs' track
    // (measured in the demo: track 52-88px, line now 87-88px).
    <div
      className={inWindow ? inWindow.frame.className : PANE_STRIP_CLASS}
      data-tauri-drag-region={inWindow?.frame.dragRegion}
      data-thread-full-window-bar={inWindow ? "" : undefined}
      style={inWindow?.frame.style}
    >
      <div
        ref={setToolbarRowNode}
        data-tight={tightToolbar ? "" : undefined}
        className={cn(
          // 14px at the right: the last button ends over the outline
          // rail's blue ticks (thread-outline), as the people below do.
          //
          // 14px at the left: the first icon starts where the subject and
          // the message cards do, 16px into the pane. The strip is pulled
          // 8px left, and a button holds its icon about 10px in.
          "group/toolbar flex w-full min-w-0 items-center overflow-hidden",
          inWindow ? (inWindow.frame.rowClassName ?? "h-12") : "h-[38px] pl-[14px] pr-[14px]",
          tightToolbar ? "gap-0" : "gap-1"
        )}
      >
      {/* min-w-0 and overflow-hidden keep the row as wide as the pane,
          so a shrink-0 button that would leave it can be measured and
          moved behind the ellipsis. */}
      {/* Over the whole window Back stands first; the rule after the
          reply group's place (the next group's own) follows it. */}
      {inWindow?.back}
      {lead ? (
        <>
          {lead}
          <span aria-hidden className="mx-2 h-6 w-px shrink-0 bg-[var(--mail-thread-chrome-line)]" />
        </>
      ) : null}
      {/* No Reply, Reply all or Forward here: they are in the reply tray
          at the foot of the thread, and one place is enough (Ulrik,
          2026-12-05). */}
      {/* Snooze first, leftmost on the strip (Ulrik, 2026-12-05). Like
          the buttons after it, it leaves on its own when the row runs out
          of room. See `hidden`. */}
      {hidden.has("snooze") ? null : (
        <SnoozeMenu
          onSnooze={onSnooze}
          onCancelSnooze={onCancelSnooze}
          currentUntil={snoozedUntil}
          openSignal={snoozeMenuSignal}
          title={`${t("actionSnooze")} (${formatShortcut(
            shortcuts.snooze
          )})`}
        />
      )}
      {/* Next: who answers, on a thread of a mailbox the
          team reads together. The assignee's initials once there is one. */}
      {mailHasTeamRecords() ? (
        <TeamThreadControl account={thread.account} threadId={thread.threadId} newestId={thread.messages.at(-1)?.id} />
      ) : null}
      {/* No team discussion button here: it is in the reply tray, right of
          the emoji button, and one is enough (Ulrik, 2026-12-01). */}
      {/* Each of these leaves on its own, when the row runs out of
          room — not as a group. See `hidden`. */}
      {hidden.has("read") ? null : (
        <ThreadAction
          label={`${t(
            unread ? "markAsRead" : "markAsUnread"
          )} (${formatShortcut(shortcuts.toggleUnread)})`}
          icon={MailDotIcon}
          onClick={onToggleUnread}
        />
      )}
      {/* Near snooze, because the two are the same question asked
          the other way round: one puts a conversation out of the way
          until later, the other keeps it in the way until it is done.
          A filled teal pin is the only thing here that says it is
          already on — the rest of the strip does something each time
          it is pressed, and this one is a state. */}
      {onTogglePin && !hidden.has("pin") ? (
        <ThreadAction
          label={`${t(pinned ? "unpin" : "pinToTop")} (${formatShortcut(
            shortcuts.togglePin
          )})`}
          icon={Pin}
          /* The accent, which is the one colour that is the same teal
             in both themes — see --mail-accent. */
          className={
            pinned
              ? "text-[var(--mail-accent)] [&_svg]:fill-current"
              : undefined
          }
          onClick={onTogglePin}
        />
      ) : null}
      {canWatchWhilePaused && !hidden.has("watch") ? (
        <ThreadAction
          label={m.watchActionLabel}
          icon={BellRing}
          className={
            watchedWhilePaused
              ? "text-[var(--mail-accent)]"
              : undefined
          }
          onClick={toggleWatchWhilePaused}
        />
      ) : null}
      <span
        aria-hidden
        className="mx-1.5 h-5 w-px shrink-0 bg-[var(--mail-chrome-border)] group-data-[tight]/toolbar:mx-1"
      />
      {/* Not in Trash: the mail is deleted, and the list rows there do
          not offer Archive either. Restore is the way out of Trash. Before
          the move menu (Ulrik, 2026-12-05). */}
      {inTrash ? null : (
        <ThreadAction
          label={`${t("actionArchive")} (${formatShortcut(
            shortcuts.archive
          )})`}
          icon={Archive}
          onClick={onArchive}
        />
      )}
      {hidden.has("move") ? null : (
        <MoveToFolderMenu
          folders={folders}
          account={account}
          onMoved={onMoveToFolder}
          destinations={{
            inbox: onMoveToInbox,
            archived: onArchive,
            junk: onJunk,
            trash: inTrash
              ? undefined
              : () => onTrash({ account, threadId }),
          }}
          here={here}
          rulesFor={account && threadId ? { account, threadId } : undefined}
          openSignal={moveMenuSignal}
          title={`${t("moveToFolder")} (${formatShortcut(shortcuts.moveToFolder)})`}
        />
      )}
      {/* Already in the bin: the useful action is getting it out again.
          "Delete forever" stands beside it, in Trash and in Junk only.
          It is the one action with nothing behind it, so the page asks
          before it does it. */}
      {/* Junk itself is in the move menu — filing something is a move.
          Getting it back out is not, so that keeps its own action. */}
      {inJunk && onNotJunk ? (
        <ThreadAction
          label={t("notJunk")}
          icon={ShieldCheck}
          onClick={onNotJunk}
        />
      ) : null}
      {inTrash && onRestore ? (
        <ThreadAction
          label={t("restore")}
          icon={ArchiveRestore}
          onClick={onRestore}
        />
      ) : (
        <ThreadAction
          label={`${t("actionDelete")} (${formatShortcut(
            shortcuts.delete
          )})`}
          icon={Trash2}
          // The same rule as the key: in the Drafts view, the draft —
          // composer open or not. Without one this sent the whole
          // conversation to Trash.
          onClick={() =>
            fromDrafts ? requestDiscard() : onTrash({ account, threadId })
          }
        />
      )}
      {(inTrash || inJunk) && onDeleteForever ? (
        <ThreadAction
          // In Trash the delete key opens the same question.
          label={
            inTrash
              ? `${t("deleteForever")} (${formatShortcut(shortcuts.delete)})`
              : t("deleteForever")
          }
          icon={TrashForeverIcon}
          onClick={onDeleteForever}
        />
      ) : null}
      {hidden.has("print") &&
      (!mailHasTeamRecords() || !assistOn || hidden.has("records")) ? null : (
        <span
          aria-hidden
          className="mx-1.5 h-5 w-px shrink-0 bg-[var(--mail-chrome-border)] group-data-[tight]/toolbar:mx-1"
        />
      )}
      {hidden.has("print") ? null : (
        <ThreadAction
          label={`${t("actionPrint")} (${formatShortcut(
            shortcuts.print
          )})`}
          icon={Printer}
          onClick={printThread}
        />
      )}
      {/* No Pop out chat button: the row's right-click menu has it, and
          its shortcut still works (2026-10-30). */}
      {/* The Reader has an Aa of its own. */}
      {inWindow ? inWindow.sizeAndMore : <ThreadZoom m={m} />}
      {mailHasTeamRecords() && assistOn && !hidden.has("records") ? (
        <ThreadAssistMenu
          busy={updatingRecords || diaryBusy}
          onPropose={(hint) => void updateRecordsFromThread(hint)}
          onProposeDiary={(hint) => void proposeDiaryFromThread(hint)}
        />
      ) : null}
      {/* Last, in the corner: the thread over the whole window. */}
      {inWindow ? null : <ThreadReaderAction m={m} />}
      <ThreadStripEnd m={m} thread={thread} span={span} trailing={inWindow?.place} inWindow={Boolean(inWindow)} />
      </div>
    </div>
  );
}

/** The strip's box in the pane. Pulled left over the w-2 resize gutter. */
const PANE_STRIP_CLASS =
  "mail-thread-toolbar mail-chrome-strip relative z-[1] -ml-2 w-[calc(100%+0.5rem)] border-b border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread-chrome)] pt-[5px]";

/**
 * The right-hand end of the action strip: the ellipsis menu holding the
 * actions that do not fit, how many messages and when, and the thread's
 * files.
 */
function ThreadStripEnd({
  m,
  thread,
  span,
  trailing,
  inWindow,
}: {
  m: ThreadPaneModel;
  thread: MailThreadDetail;
  span?: React.ReactNode;
  /** After the files: the reader's place in the list ("4 of 9" and the arrows). */
  trailing?: React.ReactNode;
  /** Over the whole window the "…" stands by the text size, not here. */
  inWindow?: boolean;
}) {
  const {
    account,
    adjustZoomFromControls,
    canWatchWhilePaused,
    folders,
    here,
    hidden,
    inTrash,
    olderParts,
    onArchive,
    onCancelSnooze,
    onJunk,
    onMoveToFolder,
    onMoveToInbox,
    onSnooze,
    onTogglePin,
    onToggleUnread,
    onTrash,
    pinned,
    printThread,
    setAttachmentPreview,
    shortcuts,
    showOverflowMenu,
    snoozedUntil,
    t,
    threadId,
    toggleWatchWhilePaused,
    unread,
    updateRecordsFromThread,
    updatingRecords,
    watchedWhilePaused,
    zoom,
  } = m;
  return (
    <div className="ml-auto flex items-center gap-1.5">
      {showOverflowMenu && !inWindow ? (
        <ThreadToolbarOverflow
          hidden={hidden}
          zoom={zoom}
          onZoomAdjust={adjustZoomFromControls}
          onPrint={hidden.has("print") ? printThread : undefined}
          onOpenReader={hidden.has("reader") ? openThreadFullWindow : undefined}
          pinned={pinned}
          onTogglePin={hidden.has("pin") ? onTogglePin : undefined}
          watched={watchedWhilePaused}
          watchLabel={m.watchActionLabel}
          onToggleWatch={canWatchWhilePaused && hidden.has("watch") ? toggleWatchWhilePaused : undefined}
          unread={unread}
          onToggleUnread={hidden.has("read") ? onToggleUnread : undefined}
          onSnooze={hidden.has("snooze") ? onSnooze : undefined}
          onCancelSnooze={onCancelSnooze}
          snoozedUntil={snoozedUntil}
          folders={folders}
          account={account}
          threadId={threadId}
          onMoveToFolder={hidden.has("move") ? onMoveToFolder : undefined}
          onMoveToJunk={onJunk}
          onMoveToInbox={onMoveToInbox}
          onArchive={onArchive}
          onTrash={inTrash ? undefined : () => onTrash({ account, threadId })}
          here={here}
          onUpdateRecords={
            hidden.has("records")
              ? (hint) => void updateRecordsFromThread(hint)
              : undefined
          }
          recordsBusy={updatingRecords}
          printLabel={`${t("actionPrint")} (${formatShortcut(
            shortcuts.print
          )})`}
          popOutLabel={`${t("popOutChat")} (${formatShortcut(
            shortcuts.popOut
          )})`}
          pinShortcut={formatShortcut(shortcuts.togglePin)}
        />
      ) : null}
      {span}
      <ThreadAttachmentsRollup
        account={account}
        items={[
          ...olderParts.flatMap((p) => p.messages),
          ...thread.messages,
        ].flatMap((m) =>
          /*
            One invitation per message, however many times it was
            sent.

            A meeting mail carries the same event twice: once as the
            `text/calendar` part the mail is, and once as the
            `invite.ics` file attached to it. Both are calendar
            attachments, so a plain count takes a single invitation as
            two up here. The message below it draws one card, because
            the card takes the first and ignores the rest. This counts what the reader can actually show.
          */
          oneInvitePerMessage(m.attachments).map((attachment) => ({
            messageId: m.id,
            attachment,
          }))
        )}
        onPreview={(messageId, attachment) => {
          setAttachmentPreview({ messageId, attachment });
        }}
      />
      {/* Last in the strip, after the files: the people below end where
          it does. */}
      {trailing}
      <ThreadOutlineToggle
        overflows={outlineWanted(
          m.threadOverflows,
          olderParts.reduce((n, part) => n + part.messages.length, 0) + thread.messages.length
        )}
      />
    </div>
  );
}
