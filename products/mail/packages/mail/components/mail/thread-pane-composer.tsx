"use client";

/*
 * The composer band of ThreadPane's markup, moved out of ThreadPane.tsx.
 *
 * Each component takes the pane's model (`m`, from useThreadPane) and reads the
 * names it needs from it. Values the pane works out after its early
 * returns come in as props. The JSX is ThreadPane's own, word for word.
 */

import {
  FORWARD_SOURCE_OPEN_KEY as FORWARD_OPEN_KEY,
} from "@/lib/mail/storage-keys";
import * as React from "react";

import { bodyHasContent } from "@/lib/client-email-html";
import { ChevronDown, ChevronUp, Reply, SendHorizontal, ExternalLink, Trash2, X } from "lucide-react";

import { DraftAssistNotes } from "@/components/mail/team-layer";
import { COMPOSER_MAX_SHARE } from "@/components/mail/use-thread-pane-geometry";
import { isSigned, MessageSignature } from "@/components/mail/editable-signature";
import {
  AttachToolbarButton,
  ComposerDropOverlay,
  DraftAttachmentChips,
} from "@/components/mail/draft-attachments";
import { reactionQuoteText } from "@/lib/mail/reaction-message";
import { messageStamp, shortDate } from "@/lib/mail/date-format";
import { sourceSubjectOf } from "@/lib/mail/forwarded-message";
import { formatShortcut } from "@/lib/mail/shortcuts";
import { SendLaterMenu, sendButtonWord } from "@/components/mail/SendLaterMenu";
import { ComposerToolbar } from "@/components/mail/ComposerToolbar";
import { SignatureButton } from "@/components/mail/signature-button";
import { COMPOSER_TOOLBAR_BUTTON } from "@/components/mail/TextStyleMenu";
import { EmailHtmlView } from "@/components/mail/EmailHtmlView";
import { useMailColorMode } from "@/lib/mail/theme";
import { readImageChoices, useLoadImagesByDefault } from "@/components/mail/MailBubble";
import { textStyleVars, useTextStyleDefault } from "@/components/mail/use-text-style";
import { DEFAULT_COMPOSER_HEIGHT } from "@/components/mail/use-mail-layout";
import { RichTextEditor } from "@/components/ui/RichTextEditor";
import { Button } from "@/components/ui/button";
import {
  PANE_SLIDE_MS,
  PANE_SLIDE_EASE,
} from "@/lib/mail/pane-slide";
import { emailsOfRecipients } from "@/lib/mail/contact-list-types";
import { mailHasTeamRecords } from "@/lib/mail/product-flavor";
import { teamWord } from "@/lib/mail/i18n-team";
import { cn } from "@/lib/utils";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { ComposerPreview, ComposerFooter, ComposerMoreMenu, ComposerAddressRow, ComposerCardButtons } from "@/components/mail/thread-composer-parts";
import { ComposerMinimiseProvider } from "@/components/mail/composer-minimise";
import { ComposerFieldRows } from "@/components/mail/thread-composer-rows";
import { useComposerCardFloor, useComposerMoreBelow } from "@/components/mail/use-composer-more-below";


/** The band across the foot of the pane, wherever the reply is written. */
const BAND_ACROSS = "border-t border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread-chrome)]";

/**
 * The reply under the thread, not in the Reader, the floating card or
 * focus. It stands on the foot of the pane like the others: it used to
 * float over the end of the thread as a card with a shadow, and was
 * docked again on 2026-11-02.
 */
function isInlineReply(p: {
  inReader: boolean;
  floating?: boolean;
  bandFills: boolean;
  replyFocusSliding: boolean;
}): boolean {
  return !p.inReader && !p.floating && !p.bandFills && !p.replyFocusSliding;
}

/**
 * The widest one's own message may be in the thread: `.mail-bubble-column`
 * in mail.css, the same expression, so the reply lines up with what it
 * will become. A width dragged for messages is followed here too.
 */
const OWN_MESSAGE_WIDTH =
  "min(calc(100% - 14px), var(--mail-bubble-user-width, max(340px, min(75%, 640px))))";

function replyCardWidth(wholeWidth: boolean, pct: number | null): string {
  if (wholeWidth) return "100%";
  return pct == null ? OWN_MESSAGE_WIDTH : `${pct}%`;
}

/** The composer band under the thread: the reply, reply-all or forward being written, with its recipients, subject, tools and send. */
export function ThreadComposerBand({
  m,
  chatStyle,
  inReader = false,
}: {
  m: ThreadPaneModel;
  chatStyle: boolean;
  /** Drawn at the foot of the Reader's column (see reader-composer). */
  inReader?: boolean;
}) {
  const {
    draftNotes,
    draftWorking,
    attachDragging,
    attachDropHandlers,
    attachPasteHandlers,
    bandFills,
    card,
    compactComposer,
    composerColumnRef,
    composerHeight,
    composerHeightSet,
    composerWidthPct,
    resetComposerWidth,
    dismissDraftNotes,
    editRecipients,
    editorKey,
    floating,
    forwardSource,
    forwarding,
    fullWidthComposer,
    includeSignature,
    mode,
    reply,
    replyBandRef,
    replyBandRestRef,
    replyBoxPlaceholder,
    replyEditorHandle,
    fromAccount,
    replyFocus,
    replyFocusSliding,
    replyGrown,
    replyRef,
    restoreDraftBrief,
    scrollComposerFromBand,
    setEditRecipients,
    setReply,
    showPreview,
    sigSettings,
    startComposerHeightResize,
    startComposerResize,
    stopDraft,
    t,
    toList,
    zoom,
  } = m;
  const textDefaults = useTextStyleDefault(fromAccount);
  // The letter: the one part of the card that scrolls.
  const letterRef = React.useRef<HTMLDivElement | null>(null);
  /* In the Reader the column is the measure: the box takes all of it, and
     there are no edges to drag. A pane under 900px keeps the edges: the
     reply is docked to the foot now, and its width is still the writer's
     to choose. Only under 700px is there no room for a narrower box. */
  const wholeWidth =
    inReader || compactComposer || card.full || forwarding;
  const inline = isInlineReply({ inReader, floating, bandFills, replyFocusSliding });
  const minimiseValue = useBandMinimise(inline, bandFills, mode, card.minimised);
  const held = useHeldHeight(inline, mode);
  const startHeightDrag = (event: React.PointerEvent) => {
    const band = replyBandRef.current;
    held.hold(band ? band.getBoundingClientRect().height / (zoom || 1) : 0);
    startComposerHeightResize(event);
  };
  const ceiling = composerHeightSet
    ? `${composerHeight / (zoom || 1)}px`
    : `${COMPOSER_MAX_SHARE / (zoom || 1)}vh`;
  const moreBelow = useComposerMoreBelow(
    letterRef,
    `${mode}|${showPreview}|${bandFills}|${editorKey}`
  );
  useComposerCardFloor(replyRef, letterRef, `${mode}|${showPreview}|${bandFills}|${editorKey}`);
  return (
    <ComposerMinimiseProvider value={minimiseValue}>
      {mode ? (
        /*
          The sweep's frame. Neutral at rest — display: contents, so the
          band beneath is an ordinary child of the column — and, while the
          focus is changing, absolute over the pane with the clip edge
          travelling across it. The band inside already stands where it is
          going: filling the frame on the way up, back on its resting
          strip at the bottom on the way down, so the edge only ever
          reveals what will be there when it stops.
        */
        <div
          className={
            replyFocusSliding
              ? "absolute inset-0 z-10 transition-[clip-path] motion-reduce:transition-none"
              : held.held
                ? // A box of its own, to carry the margin: see useHeldHeight.
                  "relative z-20 flex min-h-0 shrink-0 flex-col"
                : "contents"
          }
          style={
            !replyFocusSliding
              ? held.frameStyle(ceiling, zoom)
              : {
                  clipPath: replyGrown
                    ? "inset(0px)"
                    : `inset(calc(100% - ${Math.max(
                        replyBandRestRef.current,
                        160
                      )}px) 0px 0px 0px)`,
                  willChange: "clip-path",
                  transitionDuration: `${PANE_SLIDE_MS}ms`,
                  transitionTimingFunction: PANE_SLIDE_EASE,
                }
          }
        >
        <div
          ref={replyBandRef}
          data-mail-reply-open=""
          onWheel={bandFills ? undefined : scrollComposerFromBand}
          className={cn(
            "mail-composer-region relative flex min-h-0 flex-col pb-4",
            // Under the thread, the seam above is already air enough.
            inline ? "pt-1.5" : "pt-3",
            BAND_ACROSS,
            /* Edge to edge at this width, all but the right: the box was
               ending exactly where the window does, and the words in it
               ran up to the glass. The left has the list beside it to
               stand off, and the right had nothing. Eight pixels, which
               is what the box needed and all the room there is to give.

               The floating card is not a pane in a window. It stands on
               its own, with its own border down both sides and nothing
               beside it to stand off, so the left is given the same eight
               pixels as the right. */
            inReader
              ? "mail-reader-composer-band rounded-t-xl border-x px-3"
              : compactComposer
              ? floating
                ? "px-2"
                : "pl-0 pr-2"
              : fullWidthComposer
                ? "px-3"
                : "px-8",
            /* The card put away keeps everything it holds — the words, the
               caret, the files picked — and shows none of it. */
            minimiseValue.hideBand && "hidden",
            bandFills && "flex-1",
            !bandFills && "overflow-hidden"
          )}
          /*
            How much of the pane the reply may take, on the band rather than
            on the box inside it.

            If the ceiling sits on the words alone, everything around them —
            the recipients, a forward's own banner and subject, the row with
            Send on it — is added to it. On a short window that puts Send
            below the sill, with nothing to scroll to reach it: the thread
            scrolls, and the band it sits above does not.

            Zoom is on this band, not on the card. If the card holds the
            zoom, a 45vh cap is drawn at 118% and the foot sits off the
            window. The cap is divided by the zoom, so the band that is seen
            is 45vh (or the dragged height) and the words scroll inside it.

            Bounded here, the parts that cannot shrink take what they need
            and the words take the rest. Not in focus mode, where the band
            is the pane.
          */
          style={
            replyFocusSliding
              ? replyFocus
                ? // Sweeping open: the band already fills the frame.
                  ({
                    zoom,
                    position: "absolute",
                    inset: 0,
                  } as React.CSSProperties)
                : // Sweeping shut: the band already stands on its resting
                  // strip at the bottom, at its resting bounds, and the
                  // closing edge comes down to meet it.
                  ({
                    zoom,
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    maxHeight: composerHeightSet
                      ? `${composerHeight / (zoom || 1)}px`
                      : `${COMPOSER_MAX_SHARE / (zoom || 1)}vh`,
                  } as React.CSSProperties)
              : bandFills
                ? ({ zoom } as React.CSSProperties)
                : ({
                    zoom,
                    maxHeight: ceiling,
                    ...held.style(ceiling),
                  } as React.CSSProperties)
          }
        >
          {/*
            The line where the thread stops and the reply starts is the
            handle, all the way across.

            It is not the top edge of the box itself, which is a different
            line. The box is right-aligned and as narrow as its dragged
            width. So a handle there begins somewhere in the middle of the
            pane and sits on the recipients: a few pixels over the To field,
            found by hunting for the cursor to change. This is the
            seam the reader can already see, it runs the width of the pane,
            and dragging a seam is what a seam is for.

            Not in focus mode, where the box is already the whole pane and
            there is nothing to give it.
          */}
          {bandFills ? null : (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("resizeReplyHeight")}
              title={t("dragToResize")}
              onPointerDown={startHeightDrag}
              className="absolute inset-x-0 top-0 z-10 h-3 -translate-y-1/2 cursor-ns-resize touch-none"
            />
          )}
          {/* Full-width measure root so % width is of the content box, not padding. */}
          <div className={cn("flex min-h-0 w-full flex-1 flex-col", floating ? "items-center" : "items-end")}>
          {/* Right-aligned at the width of one's own messages, until an
              edge is dragged; a double-click on one goes back to that.
              Centred in a window of its own: there is no thread beside it
              to line up with (2026-12-20). */}
          <div
            className="relative flex min-h-0 flex-1 flex-col"
            // Its dragged width, until there is not enough pane for a
            // width to be worth choosing.
            style={{
              /* The card given the whole window is all for this message,
                 so the box takes it — right-aligned at a share of a pane
                 that wide, it stood with half the dialog empty beside it. */
              width: replyCardWidth(wholeWidth, composerWidthPct),
              maxWidth: "100%",
            }}
          >
          {/* No edges to drag while the box is the whole pane: there is
              nowhere for either to go, and a handle that cannot move is a
              handle that reads as broken. */}
          {wholeWidth ? null : (
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("resizeReplyWidth")}
                title={t("dragToResize")}
                onPointerDown={startComposerResize("left")}
                onDoubleClick={resetComposerWidth}
                className="absolute inset-y-0 left-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none"
              />
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("resizeReplyWidth")}
                title={t("dragToResize")}
                onPointerDown={startComposerResize("right")}
                onDoubleClick={resetComposerWidth}
                className="absolute inset-y-0 right-0 z-10 w-2 translate-x-1/2 cursor-col-resize touch-none"
              />
            </>
          )}
          {/* Hidden (not unmounted) during preview so the draft is kept.

              Scrolls when what it holds is taller than the band. A forward
              on a short window can fill the band with its banner, subject
              and recipients. Without a floor, the box that you type in is
              squeezed to nothing: a toolbar and no place to write. So the
              box keeps a floor, and this column scrolls rather than let the
              band cut Send off below it. That is the last resort, in a very
              short window: otherwise the card fits the band and only the
              letter inside it scrolls. */}
          <div
            ref={composerColumnRef}
            className={cn(
              "mail-composer-column flex min-h-0 flex-1 flex-col",
              !bandFills && "overflow-y-auto",
              // Last: cn() keeps the last display class, so "hidden" before
              // "flex" was dropped and the card showed above the preview.
              showPreview && "hidden"
            )}
          >
          <ComposerHead m={m} chatStyle={chatStyle} />
            {draftNotes || draftWorking ? (
              <DraftAssistNotes
                result={draftNotes}
                working={draftWorking}
                onStop={stopDraft}
                onRestoreBrief={restoreDraftBrief}
                onDismiss={dismissDraftNotes}
              />
            ) : null}
            <div
            ref={replyRef}
            className={cn(
              // The card is chrome and takes the theme; only the box you
              // type in is a light island — see below, and the compose
              // window, which is split the same way.
              "mail-composer-card relative flex flex-1 flex-col rounded-surface border border-[var(--mail-compose-edge)] bg-white focus-within:border-[var(--mail-compose-edge-focus)]",
              // A fixed frame: it shrinks to the band's ceiling and the letter
              // inside it scrolls, so its border and Send at its foot never
              // move. When it was as tall as its words and scrolled inside
              // the band, Send was a sticky row drawing the card's foot, and
              // at a fractional zoom WebKit drew those borders on half pixels.
              "min-h-0",
              bandFills && "mail-composer-card-focus"
            )}
            {...attachDropHandlers}
            {...attachPasteHandlers}
          >
              <ComposerDropOverlay visible={attachDragging} />
              {/* The box's own top edge sizes it too: it is the edge the
                  hand goes to, more than the seam above the recipients. */}
              <BoxTopHandle m={m} shown={inline} onPointerDown={startHeightDrag} />
              {editRecipients ? <ComposerFieldRows m={m} /> : null}
              {/* Where the words go. No light island: what you write is
                  shown in the thread on a dark bubble now, so writing it on
                  a white one would be the odd half of the pair. In focus
                  mode this is the child that grows, so it carries the flex
                  chain the editor needs. */}
              {/* The message, the signature and the files scroll as one:
                  the signature is the end of the letter, not a lid on it.
                  If it sits under a box that scrolls by itself, a long
                  reply stops mid-sentence and the signature begins. */}
              <div
                ref={letterRef}
                /* Writing puts the opened recipients away again, down to
                   the one line, when there is somebody to send to. Not on
                   a forward, whose rows are its head. */
                onFocusCapture={() => {
                  if (editRecipients && !forwarding && toList.length) setEditRecipients(false);
                }}
                className={cn(
                  "mail-composer-scroll flex-1 rounded-t-xl",
                  // A floor of about three lines, so there is always a place
                  // to click and type, however much sits above the box.
                  bandFills ? "flex min-h-0 flex-col" : "min-h-[4.5rem]"
                )}
              >
              {/* The box writes in the account's default font and size,
                  which mail.css reads from these. */}
              <div className="contents" style={textStyleVars(textDefaults)}>
              <RichTextEditor
                /* New words from outside the editor make a new editor (its
                   words come from defaultValue), and the toolbar below is
                   made again with it. The key is on the editor itself: on
                   the card it threw away letters typed in To (the rows are
                   in the card), and on the box around the editor it left
                   old editors stacked in the box. */
                key={editorKey}
                className="mail-message-editor"
                toolbarId="mail-reply-toolbar"
                handleRef={replyEditorHandle}
                defaultValue={reply}
                onChange={setReply}
                placeholder={
                  forwarding ? t("forwardNotePlaceholder") : replyBoxPlaceholder
                }
                /*
                  The floor never moves.

                  What the reader drags is the ceiling — how much room the
                  box may take — and an empty reply starts small whatever
                  they have set, the way it always did. Making the drag set
                  both was worse than the thing it fixed: every new reply
                  opened at the full height somebody had once dragged to,
                  with nothing in it.
                */
                minHeight={replyFocus ? 240 : bandFills ? 120 : DEFAULT_COMPOSER_HEIGHT}
              />
              </div>
              <MessageSignature
                included={includeSignature}
                saved={sigSettings?.signature}
                copy={m.composer.signatureHtml}
                onChange={m.composer.setSignatureHtml}
                editorKey={editorKey}
                bodyHandle={replyEditorHandle}
              />
              {/* Under the note, where the recipient will see it. */}
              {forwarding && forwardSource ? <ForwardSourceQuote m={m} /> : null}
              {/* The same for a reply: the history that goes with it, as it
                  will be sent — for a picked message, up to that message.
                  Not in chat style, which sends none. */}
              {!forwarding && !chatStyle && m.historyAppendix ? (
                <ReplyHistoryQuote m={m} html={m.historyAppendix.html} />
              ) : null}
              </div>
            <ComposerSendBar key={editorKey} m={m} chatStyle={chatStyle} overText={moreBelow} />
          </div>
          {/* Under the card. flow-root keeps the gap above the links
              inside it. */}
          <div className="flow-root shrink-0">
            <ComposerFooter m={m} />
          </div>
          </div>
          <ComposerPreview m={m} chatStyle={chatStyle} />
          </div>
          </div>
        </div>
        <MinimisedReplyBar m={m} minimise={minimiseValue} />
        </div>
      ) : null}
    </ComposerMinimiseProvider>
  );
}

/**
 * What stands above the card: the message a reply answers, and, while the
 * recipients are folded to one line, that line and a reply's own subject.
 * Opened, the recipients and the subject are rows in the card
 * (ComposerFieldRows).
 */
function ComposerHead({ m, chatStyle }: { m: ThreadPaneModel; chatStyle: boolean }) {
  const { editRecipients, forwarding, quotedForReply, subjectOpen, t } = m;
  return (
    <>
      {/* What this reply answers. Picking one message out of a thread used
          to do nothing you could see. */}
      {!forwarding && quotedForReply ? <QuotedReplyBanner m={m} chatStyle={chatStyle} /> : null}
      {!editRecipients && !forwarding && subjectOpen ? (
        <>
          {/* A reply's subject is the thread's; asked for, the row
              appears, and the reply keeps its place in the thread under a
              name that fits. Said where it is done. */}
          <ComposerSubjectRow m={m} />
          <p className="mb-1.5 px-1 text-xs text-stone-500">{t("newSubjectStartsConversation")}</p>
        </>
      ) : null}
      {editRecipients ? (
        <div className="flex justify-end">
          <ComposerCardButtons m={m} />
        </div>
      ) : (
        <ComposerAddressRow m={m} />
      )}
    </>
  );
}

/**
 * The subject row: always on a forward, which often starts something of
 * its own, and on a reply only when asked for, when the thread's subject no
 * longer fits.
 */
function ComposerSubjectRow({
  m,
}: {
  m: ThreadPaneModel;
}) {
  const {
    forwardSubject,
    forwarding,
    replySubject,
    setSubjectDraft,
    subjectDraft,
    subjectOpen,
    t,
  } = m;
  return (
    <label className="mb-1.5 flex items-center gap-2 rounded-control border border-stone-200 bg-white px-2.5 py-[7px]">
      <span className="shrink-0 text-xs text-muted-foreground">
        {t("fieldSubject")}
      </span>
      <input
        value={subjectDraft}
        onChange={(e) => setSubjectDraft(e.target.value)}
        placeholder={forwarding ? forwardSubject : replySubject}
        autoFocus={subjectOpen && !forwarding}
        className="min-w-0 flex-1 bg-transparent text-sm text-stone-800 outline-none placeholder:text-stone-400"
      />
    </label>
  );
}

/**
 * What this reply answers: the one message picked out of the thread, with
 * the way back to answering the whole thread.
 *
 * In chat style the picked message goes as a card on top of the reply, so
 * the strip shows it as one. In an ordinary conversation nothing goes on
 * top: the message is in the history under the reply. A card here said
 * otherwise, so the strip is one plain line (2026-11-10).
 */
function QuotedReplyBanner({
  m,
  chatStyle,
}: {
  m: ThreadPaneModel;
  chatStyle: boolean;
}) {
  const {
    quotedForReply,
    setQuoteMessageId,
    t,
  } = m;
  // The caller shows this only with a message picked; said here too for the types.
  if (!quotedForReply) return null;
  const who = quotedForReply.own
    ? t("yourself")
    : quotedForReply.fromName || quotedForReply.fromEmail;
  if (!chatStyle) {
    return (
      <div className="mb-1.5 flex items-center gap-1.5 px-1 text-xs text-stone-500">
        <Reply className="h-3.5 w-3.5 shrink-0 text-stone-400" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {t("answeringMailFrom", { name: who, date: shortDate(quotedForReply.sentAt) })}
        </span>
        <button
          type="button"
          title={t("answerThreadInstead")}
          aria-label={t("answerThreadInstead")}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-stone-400 hover:bg-stone-200/70 hover:text-stone-700"
          onClick={() => setQuoteMessageId(null)}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }
  return (
    <div className="mb-2 flex items-start gap-2 rounded-control border border-stone-200 bg-stone-50 px-3 py-2">
      <Reply
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-400"
        aria-hidden
      />
      <span className="min-w-0 flex-1">
        <span className="block text-[11px] font-semibold text-stone-500">
          {t("replyingTo")} {who}
        </span>
        <span className="mt-0.5 block truncate text-xs text-stone-600">
          {reactionQuoteText(quotedForReply.bodyText) || t("noText")}
        </span>
      </span>
      <button
        type="button"
        title={t("answerThreadInstead")}
        aria-label={t("answerThreadInstead")}
        className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-stone-400 hover:bg-stone-200/70 hover:text-stone-700"
        onClick={() => setQuoteMessageId(null)}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** Whether the forwarded message is shown whole. Kept across forwards. */
function readForwardOpen(): boolean {
  try {
    return window.localStorage.getItem(FORWARD_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * What is going with a forward, under the note: which message (the
 * conversation before it goes too). It goes out under the note, so it is
 * shown there.
 *
 * One line at first, and the whole message on "Show more": a note is often
 * about the message it forwards, and the writer has to be able to read it
 * again while writing. The choice is kept, so somebody who opens it once
 * finds it open on the next forward. The message is drawn as it is in the
 * thread, with its pictures on the same terms.
 */
function ForwardSourceQuote({
  m,
}: {
  m: ThreadPaneModel;
}) {
  const {
    forwardSource,
    t,
    zoom,
  } = m;
  const [open, setOpenState] = React.useState(readForwardOpen);
  const [loadImagesByDefault] = useLoadImagesByDefault();
  // The quote is drawn for white paper; on the dark box its colours are
  // re-lit, as a message's are in the thread, or it read dark on dark.
  const inTheDark = useQuoteInTheDark();
  const setOpen = (next: boolean) => {
    setOpenState(next);
    try {
      window.localStorage.setItem(FORWARD_OPEN_KEY, next ? "1" : "0");
    } catch {
      /* not kept: the choice holds for this forward */
    }
  };
  // The caller shows this only on a forward with its source; said here too for the types.
  if (!forwardSource) return null;
  // The header the recipient gets (forwarded-message.ts), so the box shows
  // the forward as it goes. An arrow and a quote bar here read as something
  // Habits adds to the mail (reported 2026-11-11).
  const from = forwardSource.fromName
    ? `${forwardSource.fromName} <${forwardSource.fromEmail}>`
    : forwardSource.fromEmail;
  const header = [
    `From: ${from}`,
    `Date: ${messageStamp(forwardSource.sentAt)}`,
    `Subject: ${sourceSubjectOf(forwardSource, m.thread?.subject ?? "")}`,
    `To: ${forwardSource.toEmails.join(", ")}`,
  ];
  const allowImages =
    loadImagesByDefault ||
    (readImageChoices()[forwardSource.fromEmail.trim().toLowerCase()] ?? false);
  // As the links under the box (Add signature, Edit subject): the one
  // colour in the box is Send.
  const link = "whitespace-nowrap text-xs text-stone-500 underline-offset-2 hover:text-stone-800 hover:underline";
  return (
    <div data-forward-source="" className="mx-3 mb-3 text-[13px] text-stone-600">
      <div className="leading-normal">
        <b>---------- Forwarded message ----------</b>
        {header.map((row) => (
          <div key={row} className="break-words">
            {row}
          </div>
        ))}
      </div>
      {open ? (
        <>
          <div className="mt-3">
            {forwardSource.bodyHtml ? (
              <EmailHtmlView
                html={forwardSource.bodyHtml}
                inlineImages={forwardSource.inlineImages}
                allowImages={allowImages}
                zoom={zoom}
                {...inTheDark}
              />
            ) : (
              <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-stone-700">
                {forwardSource.bodyText || "(no text)"}
              </p>
            )}
          </div>
          <button type="button" className={cn(link, "mt-1")} onClick={() => setOpen(false)}>
            {t("showLess")}
          </button>
        </>
      ) : (
        <span className="mt-3 flex items-baseline gap-2">
          <span className="min-w-0 truncate">
            {reactionQuoteText(forwardSource.bodyText) || "(no text)"}
          </span>
          <button type="button" className={link} onClick={() => setOpen(true)}>
            {t("showMore")}
          </button>
        </span>
      )}
    </div>
  );
}

/**
 * The quoted history under a reply, as the recipient will get it.
 *
 * A forward always showed the message it carries. A reply sent up to 25
 * earlier messages with nothing on screen to say so. Folded behind a •••
 * pill, as Gmail does, and folded again on every new reply: the history is
 * long, and a choice kept from one reply opened it under every reply after.
 */
/** What EmailHtmlView needs to draw a quote on the dark box. */
function useQuoteInTheDark(): { bodyColor?: string; darkRecolor?: boolean } {
  const dark = useMailColorMode() === "dark";
  return dark ? { bodyColor: "#e2e9f0", darkRecolor: true } : {};
}

function ReplyHistoryQuote({ m, html }: { m: ThreadPaneModel; html: string }) {
  const { t, zoom } = m;
  const [open, setOpen] = React.useState(false);
  const [loadImagesByDefault] = useLoadImagesByDefault();
  // The quote is drawn for white paper; on the dark box its colours are
  // re-lit, as a message's are in the thread, or it read dark on dark.
  const inTheDark = useQuoteInTheDark();
  // Open, the ••• goes, as in Gmail: a pill that stays where it was says
  // nothing about what it did. The way to fold it again is at the foot of
  // the history, where the reader is once they have read it.
  return (
    <div data-reply-history="" className="mx-3 mb-2.5 text-[13px] text-stone-600">
      {open ? (
        <>
          <div className="border-l-2 border-stone-200 pl-3">
            <EmailHtmlView html={html} allowImages={loadImagesByDefault} zoom={zoom} {...inTheDark} />
          </div>
          <button
            type="button"
            aria-expanded
            className="mt-2 inline-flex h-5 items-center gap-1 rounded-full bg-stone-200/70 px-2 text-[11px] leading-none text-stone-600 hover:bg-stone-200"
            onClick={() => setOpen(false)}
          >
            <ChevronUp className="h-3 w-3" aria-hidden />
            {t("hideQuotedText")}
          </button>
        </>
      ) : (
        <button
          type="button"
          title={t("showQuotedText")}
          aria-label={t("showQuotedText")}
          aria-expanded={false}
          className="inline-flex h-4 items-center rounded-full bg-stone-200/70 px-2 text-[10px] leading-none tracking-[0.15em] text-stone-600 hover:bg-stone-200"
          onClick={() => setOpen(true)}
        >
          <span aria-hidden>•••</span>
        </button>
      )}
    </div>
  );
}

/**
 * Under the box you type in: the files, docked above Send, then Send with
 * its section for when, the toolbar, and the rest of the row.
 */
function ComposerSendBar({
  m,
  chatStyle,
  overText,
}: {
  m: ThreadPaneModel;
  chatStyle: boolean;
  /** The letter runs on below the frame: a soft shadow says there is more. */
  overText: boolean;
}) {
  const {
    addAttachFiles,
    attachItems,
    attachmentsReady,
    canOpenInOutlook,
    armedSendAt,
    setArmedSendAt,
    canSendLater,
    discardComposer,
    forwarding,
    handingOver,
    mode,
    openInOutlook,
    outlookElsewhere,
    outlookTarget,
    removeAttach,
    replyEditorHandle,
    fromAccount,
    includeSignature,
    setIncludeSignature,
    setSigDialogOpen,
    sigSettings,
    reply,
    send,
    sendForward,
    sending,
    setDraftPreviewId,
    setShowPreview,
    shortcuts,
    t,
    toList,
  } = m;
  const canSend =
    !sending &&
    emailsOfRecipients(toList).length > 0 &&
    attachmentsReady &&
    (forwarding || bodyHasContent(reply) || attachItems.length > 0);
  return (
    /* The card's foot: an ordinary row under the letter, which scrolls
       above it (useComposerMoreBelow). */
    <div
      className={cn(
        "flex shrink-0 flex-col gap-1.5 rounded-b-surface bg-white px-3 pb-2.5 pt-1",
        overText && "shadow-[0_-10px_12px_-10px_rgba(28,25,23,0.18)]"
      )}
    >
      {/* The files, docked here above Send rather than at the end
          of the body: a long reply scrolled them out of view, and a
          file was attached twice for want of seeing it once. */}
      <DraftAttachmentChips
        docked
        className="pb-1"
        items={attachItems}
        onRemove={removeAttach}
        onPreview={setDraftPreviewId}
      />
      <div className="flex flex-wrap items-center gap-3">
        {/* One control: Send, and a section that says when. Not on a
            forward — that leaves through its own path, which has
            nowhere to put a time. */}
        <div className="inline-flex items-stretch overflow-hidden rounded-control">
          <Button
            type="button"
            className="h-8 rounded-none bg-teal-600 pl-3 pr-2 text-sm font-semibold text-white hover:bg-teal-700"
            /* Named with its key, the way the actions above the
               thread are. The same key sends a forward, so the
               tooltip follows the word on the button. */
            title={`${t(forwarding ? "actionForward" : "send")} (${formatShortcut(
              shortcuts.send
            )})`}
            disabled={!canSend}
            data-send-main=""
            onClick={() => void (forwarding ? sendForward() : send())}
          >
            {/* Before the word, pointing the way out. A forward is
                a send too, so it carries the same arrow.

                Under the 16px the button gives every icon it
                holds — an arrow beside one word reads as a mark
                on it rather than a button of its own. The `!`
                is what beats the button's rule, which reaches
                the icon as a descendant and so outranks a plain
                class on it. */}
            <SendHorizontal aria-hidden className="!size-3.5" />
            {sendButtonWord(t, { sending, forwarding, armed: armedSendAt })}
          </Button>
          <SendLaterMenu
            account={fromAccount}
            armed={forwarding ? null : armedSendAt}
            onArm={setArmedSendAt}
            schedule={canSendLater}
            scheduleDisabled={!canSend}
            onPick={(iso) => void (forwarding ? sendForward(iso) : send(iso))}
            extras={[
              ...(mailHasTeamRecords() &&
              !forwarding &&
              (mode === "reply" || mode === "replyAll")
                ? [
                    {
                      id: "updateRecords",
                      label: teamWord(t, "sendAndUpdateRecords") ?? "",
                      disabled:
                        sending ||
                        !emailsOfRecipients(toList).length ||
                        !attachmentsReady ||
                        (!bodyHasContent(reply) && !attachItems.length),
                      onSelect: () =>
                        void send(undefined, { updateRecords: true }),
                    },
                  ]
                : []),
              {
                id: "preview",
                label: t("previewFirst"),
                onSelect: () => setShowPreview(true),
              },
              ...(canOpenInOutlook
                ? [
                    {
                      id: "outlook",
                      label: t("openInOutlookInstead"),
                      icon: <ExternalLink aria-hidden />,
                      title: outlookElsewhere
                        ? t("openInOutlookFrom", {
                            account: outlookTarget,
                          })
                        : undefined,
                      disabled:
                        sending ||
                        handingOver ||
                        !emailsOfRecipients(toList).length ||
                        !attachmentsReady ||
                        (!bodyHasContent(reply) && !attachItems.length),
                      onSelect: () => void openInOutlook(),
                    },
                  ]
                : []),
            ]}
            trigger={
              <button
                type="button"
                aria-label={t("sendOptions")}
                title={t("sendOptions")}
                className="flex h-8 items-center border-l border-white/25 bg-teal-600 pl-1.5 pr-2 text-white hover:bg-teal-700 disabled:opacity-50"
              >
                <ChevronDown className="h-4 w-4" aria-hidden />
              </button>
            }
          />
        </div>
        {/* Quill binds to this element by id and writes its own
            classes on it, so nothing here sets className: React
            would overwrite them on the next render and leave the
            buttons unstyled.

            The lists have their own buttons on it; the rest of the
            formats wait behind Aa. */}
        {/* The paperclip with the formatting buttons, in their rhythm:
            the row's own gap stood between it and Aa, twice the gap
            between any two buttons before it. */}
        <span className="flex items-center">
          <ComposerToolbar id="mail-reply-toolbar" editorHandle={replyEditorHandle} account={fromAccount} />
          <SignatureButton
            account={fromAccount}
            reply
            included={isSigned(includeSignature, m.composer.signatureHtml, sigSettings?.signature)}
            copy={m.composer.signatureHtml}
            disabled={sending}
            onPick={(next) => {
              setIncludeSignature(next.included);
              m.composer.setSignatureHtml(next.copy);
            }}
            onEditSignatures={() => setSigDialogOpen(true)}
          />
          <AttachToolbarButton
            onPick={addAttachFiles}
            disabled={sending}
            className={COMPOSER_TOOLBAR_BUTTON}
          />
        </span>
        {/* No size line: the chips above the row name every file
            already, and the compose box says it once too. What is
            left of a warning is the one below, which speaks only
            when a forward is near the provider's limit. */}
        {/* One row, so the bin sits level with Send rather than on
            a line of its own under it. There were two rows because
            the second held Add signature, Preview and Chat style
            as well; those are behind the ··· beside the bin now. */}
        <span className="ml-auto flex items-center gap-1">
          <ComposerMoreMenu m={m} chatStyle={chatStyle} />
          {/* The bin only bins. Escape is what asks first, and
              what it asks with is the dialog at the foot of this
              component — over the whole reader rather than in the
              corner it was pointing at. */}
          <button
            type="button"
            title={t(forwarding ? "discardForward" : "discardReply")}
            aria-label={
              t(forwarding ? "discardForward" : "discardReply")
            }
            className="mail-composer-discard rounded p-1 text-stone-500"
            onClick={discardComposer}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </span>
      </div>
    </div>
  );
}

/**
 * Put away to a bar (composer-minimise). Only the reply under the thread:
 * the Reader's and focus mode's reply is the page. A new reply opens: the
 * state is reset as the mode changes, in the render, not after it.
 */
function useBandMinimise(inline: boolean, bandFills: boolean, mode: unknown, cardMinimised: boolean) {
  const [state, setState] = React.useState({ mode, minimised: false });
  if (state.mode !== mode) setState({ mode, minimised: false });
  const available = inline && !bandFills;
  const minimised = available && state.mode === mode && state.minimised;
  const setMinimised = React.useCallback((next: boolean) => setState((s) => ({ ...s, minimised: next })), []);
  return React.useMemo(
    () => ({ available, minimised, setMinimised, hideBand: cardMinimised || minimised }),
    [available, minimised, setMinimised, cardMinimised]
  );
}

/** The top edge of the box you type in, to size the reply's height. */
function BoxTopHandle({
  m,
  shown,
  onPointerDown,
}: {
  m: ThreadPaneModel;
  shown: boolean;
  onPointerDown: (event: React.PointerEvent) => void;
}) {
  if (!shown) return null;
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={m.t("resizeReplyHeight")}
      title={m.t("dragToResize")}
      onPointerDown={onPointerDown}
      className="absolute inset-x-3 top-0 z-20 h-2 -translate-y-1/2 cursor-ns-resize touch-none"
    />
  );
}

/**
 * A height dragged for this reply. The kept height is a ceiling, so a new
 * reply still opens small; but a drag during a reply is a wish for this
 * one, and an empty reply under a ceiling did not move at all. Gone when
 * the next reply opens.
 *
 * Taller than it opened, the reply goes up over the end of the thread
 * rather than pushing it: a negative top margin as tall as what was added
 * keeps the thread's room, and so the email, where it was. Opening a reply
 * still makes room for it; only the drag after that covers.
 */
function useHeldHeight(inline: boolean, mode: unknown) {
  const [state, setState] = React.useState({ mode, held: false, base: 0 });
  if (state.mode !== mode) setState({ mode, held: false, base: 0 });
  /** `base`: the band's height when the first drag began, in its own pixels. */
  const hold = React.useCallback(
    (base: number) => setState((s) => (s.held ? s : { ...s, held: true, base })),
    []
  );
  const held = inline && state.mode === mode && state.held;
  const style = (height: string): React.CSSProperties => (held ? { height, zIndex: 20 } : {});
  /*
    The margin is on the frame around the band, not on the band. The band
    has the text-size zoom, and WebKit (the Mac app's engine) reads a margin
    on a zoomed box two ways: unzoomed when it shares out the column's room,
    zoomed when it places the box. At a text size over 100% the band went up
    further than it grew, and stopped short of the foot of the pane: a band
    of empty room under the card, wider with each pixel dragged. The frame
    has no zoom, so its margin is in screen pixels and is read one way.
  */
  const frameStyle = (height: string, zoom: number): React.CSSProperties | undefined =>
    held
      ? {
          // Never below zero: a reply dragged shorter than it opened gives
          // the room back to the thread rather than leaving a gap.
          marginTop: `min(0px, calc((${state.base}px - ${height}) * ${zoom || 1}))`,
        }
      : undefined;
  return { held, hold, style, frameStyle };
}

/**
 * The reply put away: one bar, right-aligned as the card is, naming who it
 * is to. A press brings the card back as it was.
 */
function MinimisedReplyBar({
  m,
  minimise,
}: {
  m: ThreadPaneModel;
  minimise: { minimised: boolean; setMinimised: (next: boolean) => void };
}) {
  if (!minimise.minimised) return null;
  const first = m.toList[0];
  const name = first?.kind === "email" ? first.name || first.email : first?.name ?? "";
  return (
    <div className="mail-composer-region flex shrink-0 justify-end px-8 pb-4 pt-2" style={{ zoom: m.zoom }}>
      <button
        type="button"
        title={m.t("minimisedReplyShow")}
        onClick={() => minimise.setMinimised(false)}
        className="inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread-chrome)] px-4 py-2 text-sm text-stone-700 shadow-md hover:bg-stone-50"
      >
        <span className="truncate">{m.t("minimisedReplyTo", { name })}</span>
        <ChevronUp className="h-4 w-4 shrink-0" aria-hidden />
      </button>
    </div>
  );
}
