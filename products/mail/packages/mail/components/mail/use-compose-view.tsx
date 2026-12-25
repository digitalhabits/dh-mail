"use client";

/*
 * Everything the new-message composer knows and does, apart from what it
 * draws: the draft and its saving, the fields, the files, the account it
 * sends from, sending and scheduling, the card it floats in, and its keys.
 *
 * ComposeView calls this once, at its top, and draws from what it returns.
 * The statements here are ComposeView's own, in the order they ran, so the
 * hooks run in the same order as before.
 */

import { plainMailError } from "@/lib/mail/plain-mail-error";
import { confirmWithUndo } from "@/components/mail/undo-confirm";
import { deleteEditedOriginal, keepEditAsDraft } from "@/components/mail/scheduled-undo";
import { FLOATING_COMPOSE_SIZE_KEY } from "@/lib/mail/storage-keys";
import { ScheduledOriginalGone, takeOffScheduledOriginal, type ScheduledOriginal } from "@/lib/mail/scheduled-replace";
import { dropPendingScheduled, settlePendingScheduled, showPendingScheduled } from "@/lib/mail/scheduled-events";
import * as React from "react";
import { formatShortcut, sendsFromHere, shortcutMatchesEvent, TYPING_TARGET } from "@/lib/mail/shortcuts";
import { useMailShortcuts } from "@/lib/mail/use-mail-shortcuts";
import { toast } from "@/lib/mail/toast";
import { sayDone } from "@/lib/mail/undo-slot";

import {
  useComposerFileDrop,
  useComposerPaste,
  useDraftAttachments,
} from "@/components/mail/draft-attachments";
import { composeFromDefault } from "@/lib/mail/compose-from";
import { showStoredCompose, useComposeDraftFromOutside } from "@/components/mail/use-compose-draft-from-outside";
import { sendWithUndo } from "@/components/mail/undo-send";
import {
  useCanSendLater,
  useOutlookAccounts, sendLaterNotice } from "@/lib/mail/use-outlook-accounts";
import { isPublicMailProduct } from "@/lib/mail/product-flavor";
import { startTeamFollowUp, useComposeAssistant } from "@/components/mail/team-layer";
import { outlookDraftAccount } from "@/lib/mail/outlook-handover";
import { hideDraftRows, localDraftRowKey, unhideDraftRows } from "@/components/mail/draft-selection-store";
import {
  ccBackToSelf,
  openReplyInOutlook,
  saveAttachmentsForHandover,
  withoutTrailingSignature,
} from "@/lib/mail/outlook-compose";
import { tauriInvoke } from "@/lib/mail/store/tauri";
import { formatSnoozeWakeLabel } from "@/components/mail/SnoozeMenu";
import { fetchSignatureSettings, type SignatureSettings } from "@/components/mail/SignatureDialog";
import { usePinchZoom } from "@/components/mail/use-mail-layout";
import { startPointerDrag } from "@/lib/pointer-drag";
import { type RichTextEditorHandle } from "@/components/ui/RichTextEditor";
import { bodyHasContent, bodyToEmailHtml, htmlToPlainText } from "@/lib/client-email-html";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import {
  emailsOfRecipients,
  flattenRecipientsForSend,
  recipientsFromEmails,
  type MailRecipient,
} from "@/lib/mail/contact-list-types";
import {
  COMPOSE_DRAFT_KEY,
  newComposeDraftKey,
  deleteDraft,
  markDraftHandedOver,
  getDraft,
  setDraft,
  readyAttachmentsForDraft,
  saveComposeDraft,
  type ComposeMailDraft,
  type MailDraft,
} from "@/lib/mail/local-drafts";
import { mailSay, useMailT } from "@/lib/mail/i18n";
import { newRfcMessageId } from "@/lib/mail/rfc-message-id";
import { whySendStops } from "@/lib/mail/send-check";
import { useFloatingCard } from "@/components/mail/floating-card";
import { useComposePauseWatch } from "@/components/mail/use-paused-watches";

/**
 * How large a pasted picture may be, written into the message.
 *
 * A screenshot from a modern display is several megabytes, and base64 adds a
 * third on top. Written into the body, that is what the recipient downloads
 * before they can read the first line — and nobody wants an email that
 * arrives at eight megabytes because a window was photographed.
 *
 * Above this it goes as a file instead, which is what an attachment is for.
 */
const MAX_INLINE_PASTE_BYTES = 2 * 1024 * 1024;

/**
 * How many lines the subject can take.
 *
 * The subject is the heading of the card. Two lines hold a long one. More
 * than two makes the heading the card, and pushes the message off it.
 */
const SUBJECT_MAX_LINES = 2;

/**
 * The type size of the subject, in pre-zoom pixels.
 *
 * A subject too long for two lines is set smaller until it fits, down to
 * the minimum. The maximum is the size the class gives it, repeated here
 * because the measurement writes the size on the element and then cannot
 * read the class value back.
 *
 * The ratio is the line height over the type size, which is `leading-8`
 * over `text-2xl`.
 */
const SUBJECT_MAX_PX = 24;
const SUBJECT_MIN_PX = 16;
const SUBJECT_LINE_RATIO = 4 / 3;

/** The same, measured on a data: URI — base64 is four bytes for every three. */
function dataUrlTooBig(dataUrl: string): boolean {
  const comma = dataUrl.indexOf(",");
  const base64 = comma < 0 ? dataUrl : dataUrl.slice(comma + 1);
  return Math.floor((base64.length * 3) / 4) > MAX_INLINE_PASTE_BYTES;
}

/** What to call a draft in the toast that says it has gone. */
function discardedDraftName(draft: MailDraft): string {
  const subject = draft.kind === "compose" ? draft.subject.trim() : "";
  if (subject) return subject.length > 60 ? `${subject.slice(0, 60)}…` : subject;
  const to = draft.toList.find((r) => r.kind === "email");
  if (to) return to.name || to.email;
  const list = draft.toList[0];
  return list && list.kind === "list" ? list.name : "";
}

export type ComposeViewProps = {
  accounts: string[];
  /**
   * The account tabs in force, so a new message starts from the mailbox
   * being worked in. One tab is a scope; none or several is "All".
   */
  scope?: string[];
  zoom: number;
  onZoomAdjust: (delta: number) => void;
  focusMode: boolean;
  /** Absent on a phone, where there is no list beside this to put away. */
  onToggleFocus?: () => void;
  onClose: () => void;
  /**
   * The bin was pressed and the draft is gone. Absent means close, as for
   * any other ending. The Drafts view passes this to open the next draft,
   * the way a delete in the inbox lands on the next conversation.
   */
  onDiscarded?: () => void;
  /**
   * Send this message into a floating card, so the reader can look at
   * other mail while they write it. The draft is written first and this is
   * handed its key: the card opens on the same draft, so nothing travels
   * but the name of it.
   */
  onFloat?: (draftKey: string) => void;
  /** This composer IS the floating card — see `floating` in ThreadPane. */
  floating?: boolean;
  /** Put the card away and open the message in the pane again. */
  onUnfloat?: () => void;
  /** Refresh Sent for the From mailbox after a successful send. */
  onSent?: (accountEmail: string) => void;
  /**
   * Send was pressed: the composer closes now and the mail goes when the
   * Undo count runs out. A window that holds only this composer must stay
   * open until then, or the mail would go with it (ComposeDraftWindow).
   */
  onSending?: () => void;
  /**
   * The reader took the send back inside the count.
   *
   * Open the composer again on the draft named here. It was deliberately
   * left alone by the send, so it still holds what they had written.
   */
  onUndoSend?: (draftKey: string) => void;
  seed?: {
    to: string[];
    subject: string;
    continuedFromLabel: string;
    /** Continue this stored draft rather than starting a new one. */
    draftKey?: string;
    /** Opened from the list by the arrow keys: the caret stays in the list. */
    keepFocus?: boolean;
  } | null;
};

export function useComposeView(props: ComposeViewProps) {
  const {
  accounts,
  scope,
  zoom,
  onZoomAdjust,
  focusMode,
  onToggleFocus,
  onClose,
  onDiscarded,
  onFloat,
  floating,
  onUnfloat,
  onSent,
  onSending,
  onUndoSend,
  seed,
} = props;
  const { canOpenInOutlook, canSendLater, from, fromSettledRef, handingOver, outlookElsewhere, outlookTarget, rememberFrom, setFrom, setHandingOver, setRememberFrom, t } = useComposeFrom({ accounts, scope });
  const { addAttachFiles, attachDragging, attachDropHandlers, attachItems, attachPasteHandlers, attachmentPayload, attachmentsReady, bccList, body, card, ccList, composeRef, draftKeyRef, draftPreviewId, editorHandle, editorKey, includeSignature, removeAttach, replaceAttachments, sending, setBccList, setBody, setCcList, setComposeNode, setDraftPreviewId, setEditorKey, setIncludeSignature, setShowBcc, setShowCc, setShowPreview, setSigDialogOpen, setSigSettings, setSignatureHtml, setSubject, setToList, showBcc, showCc, showPreview, sigDialogOpen, sigSettings, signatureHtml, subject, toList } = useComposeContent({ floating, onZoomAdjust, seed });
  const { watchWhilePaused, setWatchWhilePaused, canWatchWhilePaused, recordSentWatch } = useComposePauseWatch(from);
  const { armedSendAt, deleteScheduled, discardChanges, discardCompose, draftDiscardedRef, draftReadyRef, draftSaveTimerRef, editingScheduled, floatCompose, keepAsDraft, persistComposeDraft, replacesRef, setArmedSendAt, setEditingScheduled, sigTouchedRef } = useComposeDraft({ attachItems, bccList, body, ccList, draftKeyRef, from, includeSignature, onClose, onDiscarded, onFloat, showBcc, showCc, signatureHtml, subject, toList });
  const { bodyText, canSend, caretGoesTo, draftComposeWithAssist, draftNotes, draftWorking, draftingReply, flatBcc, flatCc, flatTo, hasRecipient, setCaretGoesTo, setDraftNotes, shortcuts, stopDraft } = useComposeDraftLife({ accounts, attachItems, attachmentsReady, bccList, body, ccList, draftDiscardedRef, draftKeyRef, draftReadyRef, draftSaveTimerRef, from, fromSettledRef, includeSignature, persistComposeDraft, replaceAttachments, replacesRef, seed, sending, setArmedSendAt, setBccList, setBody, setCcList, setEditingScheduled, setEditorKey, setFrom, setIncludeSignature, setShowBcc, setShowCc, setSigSettings, setSignatureHtml, setSubject, setToList, showBcc, showCc, sigTouchedRef, signatureHtml, subject, t, toList });
  // The records' follow-up after sending, as on a reply: off each time, for this message only.
  const [updateRecordsAfterSend, setUpdateRecordsAfterSend] = React.useState(false);
  const { openInOutlook, send } = useComposeSend({ updateRecordsAfterSend, armedSendAt, attachItems, attachmentPayload, attachmentsReady, body, bodyText, canOpenInOutlook, canSend, composeRef, discardCompose, draftKeyRef, draftSaveTimerRef, flatBcc, flatCc, flatTo, floatCompose, floating, from, handingOver, includeSignature, onClose, onFloat, onSending, onSent, onToggleFocus, onUndoSend, onUnfloat, outlookElsewhere, outlookTarget, recordSentWatch, replacesRef, setHandingOver, shortcuts, sigSettings, signatureHtml, subject });
  const { cardH, cardShellRef, cardW, ccInputRef, focusBody, fromSelectRef, labelClass, onSubjectKeyDown, rowClass, startCardResize, subjectInputRef, toInputRef } = useComposeForm({ caretGoesTo, composeRef, editorKey, setCaretGoesTo, subject, zoom });

  return {
    updateRecordsAfterSend,
    setUpdateRecordsAfterSend,
    armedSendAt,
    setArmedSendAt,
    editingScheduled,
    deleteScheduled,
    discardChanges,
    keepAsDraft,
    accounts,
    addAttachFiles,
    draftNotes,
    draftWorking,
    attachDragging,
    attachDropHandlers,
    attachItems,
    attachPasteHandlers,
    bccList,
    body,
    bodyText,
    canOpenInOutlook, canSend, canSendLater, canWatchWhilePaused,
    card,
    cardH,
    cardShellRef,
    cardW,
    ccInputRef,
    ccList,
    discardCompose,
    draftComposeWithAssist,
    draftPreviewId,
    draftingReply,
    editorHandle,
    editorKey,
    flatCc,
    flatTo,
    floatCompose,
    floating,
    focusBody,
    focusMode,
    from,
    fromSelectRef,
    fromSettledRef,
    handingOver,
    hasRecipient,
    includeSignature,
    labelClass,
    onClose,
    onFloat,
    onSubjectKeyDown,
    onToggleFocus,
    onZoomAdjust,
    openInOutlook,
    outlookElsewhere,
    outlookTarget,
    rememberFrom,
    removeAttach,
    rowClass,
    send,
    sending,
    setDraftNotes,
    setBccList,
    setBody,
    setCcList,
    setComposeNode,
    setDraftPreviewId,
    setEditorKey,
    setFrom,
    setIncludeSignature,
    setRememberFrom,
    setShowBcc,
    setShowCc,
    setShowPreview,
    setSigDialogOpen,
    setSigSettings,
    setSignatureHtml,
    setSubject, setToList, setWatchWhilePaused, shortcuts,
    showBcc,
    showCc,
    showPreview,
    sigDialogOpen,
    sigSettings,
    sigTouchedRef,
    signatureHtml,
    startCardResize,
    stopDraft,
    subject,
    subjectInputRef,
    t,
    toInputRef, toList, watchWhilePaused, zoom,
  };
}

/** The words, the From address and whether it is kept, Send later, and whether Outlook can take the draft. */
export function useComposeFrom({
  accounts,
  scope,
}: { accounts: ComposeViewProps["accounts"]; scope: ComposeViewProps["scope"] }) {
  const t = useMailT();
  /**
   * The address this composer opens on, settled before the first paint.
   *
   * Read while the state is made, not in an effect afterwards: an effect
   * runs after the paint, so the composer showed the first mailbox for a
   * frame and then swapped it for the remembered one, which reads as a
   * flicker on the line the eye is already on. Nothing here is
   * server-rendered to mismatch — this only ever runs in the app,
   * where `localStorage` is there to be read.
   */
  const [from, setFrom] = React.useState(() =>
    composeFromDefault(accounts, scope)
  );
  /** Ticked, the next address picked becomes the one new messages open on. */
  const [rememberFrom, setRememberFrom] = React.useState(false);
  /**
   * Whether that address is settled — by the line above, by the remembered
   * choice arriving late, or by a draft that carries its own. Whichever
   * lands first, the others must not overwrite it.
   */
  const fromSettledRef = React.useRef(accounts.length > 0);
  // Only for a composer opened before its mailboxes are known: there was
  // nothing to resolve against above, so it is resolved when they arrive.
  React.useEffect(() => {
    if (fromSettledRef.current || !accounts.length) return;
    fromSettledRef.current = true;
    setFrom(composeFromDefault(accounts, scope));
  }, [accounts, scope]);
  const canSendLater = useCanSendLater(from);
  /*
    Where a hand-over to Outlook would put this message — see the reply
    box, which explains the choice. This one is simpler: a new message
    belongs to no conversation, so there is nothing to thread it into
    either way, and the only difference the other mailbox makes is the
    address it will leave from.
  */
  const outlookAccounts = useOutlookAccounts();
  const outlookTarget = React.useMemo(
    () => outlookDraftAccount(outlookAccounts, from),
    [outlookAccounts, from]
  );
  /*
    The button does not wait for a mailbox. The route that needs one is
    the better of the two — a real draft, in the conversation — but the one
    that needs nothing is the one that reaches the mailbox this app cannot
    sign in to, which is usually the mailbox the reader is reaching for.
  */
  const canOpenInOutlook = !isPublicMailProduct();
  const outlookElsewhere = Boolean(outlookTarget) && outlookTarget !== from;
  const [handingOver, setHandingOver] = React.useState(false);
  return { canOpenInOutlook, canSendLater, from, fromSettledRef, handingOver, outlookElsewhere, outlookTarget, rememberFrom, setFrom, setHandingOver, setRememberFrom, t };
}

/** What the message holds: recipients, subject, body, signature, attachments, and the composer's own element. */
export function useComposeContent({
  floating,
  onZoomAdjust,
  seed,
}: { floating: ComposeViewProps["floating"]; onZoomAdjust: ComposeViewProps["onZoomAdjust"]; seed: ComposeViewProps["seed"] }) {
  const [toList, setToList] = React.useState<MailRecipient[]>(() =>
    seed?.to?.length ? recipientsFromEmails(seed.to) : []
  );
  const [ccList, setCcList] = React.useState<MailRecipient[]>([]);
  const [bccList, setBccList] = React.useState<MailRecipient[]>([]);
  const [showCc, setShowCc] = React.useState(false);
  const [showBcc, setShowBcc] = React.useState(false);
  const [subject, setSubject] = React.useState(seed?.subject ?? "");
  const [body, setBody] = React.useState("");
  const [editorKey, setEditorKey] = React.useState(0);
  const [includeSignature, setIncludeSignature] = React.useState(true);
  /** This message's own copy of the signature; null until it is changed. */
  const [signatureHtml, setSignatureHtml] = React.useState<string | null>(null);
  const [showPreview, setShowPreview] = React.useState(false);
  // Every send, a scheduled one too, closes the composer and is held for
  // Undo, so this composer is never seen sending.
  const [sending] = React.useState(false);
  const [sigSettings, setSigSettings] = React.useState<SignatureSettings | null>(
    null
  );
  const [sigDialogOpen, setSigDialogOpen] = React.useState(false);
  /**
   * This composer's own draft key, fixed for its lifetime.
   *
   * A composer opened to continue a draft is handed that draft's key. Any
   * other composer makes a new one, so two unsent messages can exist at once.
   * If two composers share one key, the second writes over the first.
   */
  const draftKeyRef = React.useRef<string>(
    seed?.draftKey ?? newComposeDraftKey()
  );
  const editorHandle = React.useRef<RichTextEditorHandle | null>(null);
  const composeRef = React.useRef<HTMLDivElement | null>(null);
  /**
   * Out of the way, ordinary, or the whole window — see `floating-card`,
   * the frame this card shares with the reply card.
   *
   * Only ever the first of those in the pane, which is not a card.
   */
  const card = useFloatingCard(
    Boolean(floating),
    FLOATING_COMPOSE_SIZE_KEY
  );
  /** The root element, to the pinch zoom and to the card alike. */
  const setComposeNode = React.useCallback(
    (node: HTMLDivElement | null) => {
      composeRef.current = node;
      card.cardRef.current = node;
    },
    [card.cardRef]
  );
  const {
    items: attachItems,
    ready: attachmentsReady,
    addFiles: addAttachFiles,
    remove: removeAttach,
    replaceAll: replaceAttachments,
    payload: attachmentPayload,
    whileReading,
  } = useDraftAttachments();
  /** The draft attachment open in the preview, by strip id. */
  const [draftPreviewId, setDraftPreviewId] = React.useState<string | null>(
    null
  );
  /**
   * A picture into the message itself, at the caret.
   *
   * The same for a paste and for a drop on the words, so both land the
   * same way. Too big to write in, or no editor to write into: it is a
   * file, and the caller attaches it instead.
   */
  const insertInlineImage = React.useCallback((dataUrl: string) => {
    if (dataUrlTooBig(dataUrl) || !editorHandle.current) return false;
    return editorHandle.current.insertImage(dataUrl);
  }, []);
  const { dragging: attachDragging, dropHandlers: attachDropHandlers } =
    useComposerFileDrop(addAttachFiles, {
      caretToPoint: (x, y) =>
        editorHandle.current?.caretToPoint(x, y) ?? false,
      insert: insertInlineImage,
    }, whileReading);
  const { pasteHandlers: attachPasteHandlers } =
    useComposerPaste(addAttachFiles, insertInlineImage, whileReading);
  usePinchZoom(composeRef, onZoomAdjust, true);
  return { addAttachFiles, attachDragging, attachDropHandlers, attachItems, attachPasteHandlers, attachmentPayload, attachmentsReady, bccList, body, card, ccList, composeRef, draftKeyRef, draftPreviewId, editorHandle, editorKey, includeSignature, removeAttach, replaceAttachments, sending, setBccList, setBody, setCcList, setComposeNode, setDraftPreviewId, setEditorKey, setIncludeSignature, setShowBcc, setShowCc, setShowPreview, setSigDialogOpen, setSigSettings, setSignatureHtml, setSubject, setToList, showBcc, showCc, showPreview, sigDialogOpen, sigSettings, signatureHtml, subject, toList };
}

/** The stored draft: its snapshot, its save, floating it, and discarding it; and the scheduled send it replaces. */
/**
 * What an edit of a scheduled message said when it was opened, by the
 * original it edits: Don't schedule asks whether it was changed. Text, not
 * HTML: the editor rewrites the HTML of a draft it opens.
 */
const editOpenedAs = new WeakMap<object, string>();
function editText(d: {
  subject: string;
  body: string;
  toList: readonly unknown[];
  ccList: readonly unknown[];
  bccList: readonly unknown[];
}): string {
  const words = d.body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return JSON.stringify([d.subject.trim(), words, d.toList, d.ccList, d.bccList]);
}

export function useComposeDraft({
  attachItems,
  bccList,
  body,
  ccList,
  draftKeyRef,
  from,
  includeSignature,
  onClose,
  onDiscarded,
  onFloat,
  showBcc,
  showCc,
  signatureHtml,
  subject,
  toList,
}: Pick<ReturnType<typeof useComposeFrom>, "from"> &
  Pick<ReturnType<typeof useComposeContent>, "attachItems" | "bccList" | "body" | "ccList" | "draftKeyRef" | "includeSignature" | "showBcc" | "showCc" | "signatureHtml" | "subject" | "toList"> &
  { onClose: ComposeViewProps["onClose"]; onDiscarded: ComposeViewProps["onDiscarded"]; onFloat: ComposeViewProps["onFloat"] }) {
  /* A time Set in the Send later menu, not sent yet: the Send button says
     "Send at …" (docs/mail-send-later.md). */
  const [armedSendAt, setArmedSendAt] = React.useState<string | null>(null);
  /** Opened with Edit on a scheduled message: the one it replaces. */
  const replacesRef = React.useRef<ScheduledOriginal | null>(null);
  const [editingScheduled, setEditingScheduled] = React.useState<ScheduledOriginal | null>(null);
  // Follow the sending account's "include on new messages" preference until
  // the user adds/removes the signature themselves.
  const sigTouchedRef = React.useRef(false);
  const draftReadyRef = React.useRef(false);
  const draftDiscardedRef = React.useRef(false);
  /** The draft key already thrown away, so it is not thrown away twice. */
  const discardedKeyRef = React.useRef<string | null>(null);
  const draftSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const composeSnapshotRef = React.useRef({
    from,
    toList,
    ccList,
    bccList,
    showCc,
    showBcc,
    subject,
    body,
    includeSignature,
    signatureHtml,
    attachItems,
  });
  React.useInsertionEffect(() => {
    composeSnapshotRef.current = {
      from,
      toList,
      ccList,
      bccList,
      showCc,
      showBcc,
      subject,
      body,
      includeSignature,
      signatureHtml,
      attachItems,
    };
  });
  const persistComposeDraft = React.useCallback(
    (snapshot = composeSnapshotRef.current) => {
      if (draftDiscardedRef.current) return;
      const draft: ComposeMailDraft = {
        key: draftKeyRef.current,
        kind: "compose",
        from: snapshot.from,
        subject: snapshot.subject,
        body: snapshot.body,
        toList: snapshot.toList,
        ccList: snapshot.ccList,
        bccList: snapshot.bccList,
        showCc: snapshot.showCc,
        showBcc: snapshot.showBcc,
        includeSignature: snapshot.includeSignature,
        ...(snapshot.signatureHtml != null
          ? { signatureHtml: snapshot.signatureHtml }
          : null),
        attachments: readyAttachmentsForDraft(snapshot.attachItems),
        ...(replacesRef.current ? { replacesScheduled: replacesRef.current } : null),
        updatedAt: Date.now(),
      };
      void saveComposeDraft(draft);
    },
    [draftKeyRef]
  );
  /**
   * Hand the message to the floating card.
   *
   * Written now and closed without deleting, which is the whole difference
   * from closing: the words survive the handover, and the card opens on the
   * same draft key.
   */
  const floatCompose = React.useCallback(() => {
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    persistComposeDraft();
    // No saves after the handover: the card owns the draft now.
    draftDiscardedRef.current = true;
    onFloat?.(draftKeyRef.current);
  }, [persistComposeDraft, onFloat, draftKeyRef]);
  /**
   * Throw the message away, with a way back.
   *
   * The draft as it stands is read before it goes, so Undo can put the
   * same one back — the bin is a key as well as a button now, and a key
   * is easy to press by mistake. Nothing here waits for the read: the
   * composer closes at once, and the offer stands for the toast's life.
   */
  const discardDraft = React.useCallback((verbKey: "draftDiscarded" | "changesDiscarded") => {
    const key = draftKeyRef.current;
    // Once for one draft — the bin and the delete key both come here, and
    // the read below is asynchronous, so two runs would both find a draft
    // to save and both say it had gone.
    if (discardedKeyRef.current === key) return;
    discardedKeyRef.current = key;
    draftDiscardedRef.current = true;
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    void (async () => {
      const saved = await getDraft(key).catch(() => null);
      await deleteDraft(key);
      if (!saved) return;
      // Named, so a bin pressed by mistake says which message it took: the
      // subject, or whom it was to when it had none yet.
      const name = discardedDraftName(saved);
      confirmWithUndo({
        action: "discard",
        verb: mailSay(verbKey),
        object: name ?? "",
        label: name && verbKey === "draftDiscarded" ? mailSay("draftDiscardedNamed", { name }) : mailSay(verbKey),
        onUndo: () => {
          discardedKeyRef.current = null;
          void setDraft(saved);
        },
      });
    })();
    (onDiscarded ?? onClose)();
  }, [onClose, onDiscarded, draftKeyRef]);
  /** The bin. */
  const discardCompose = React.useCallback(() => discardDraft("draftDiscarded"), [discardDraft]);
  /** Editing a scheduled message: drop the edits. The original goes as it was. */
  const discardChanges = React.useCallback(() => discardDraft("changesDiscarded"), [discardDraft]);
  const stopSaving = React.useCallback(() => {
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
  }, []);
  /**
   * Editing a scheduled message, the bin: the scheduled message is deleted,
   * with Undo, and the edits with it. Undo brings both back.
   */
  const deleteScheduled = React.useCallback(() => {
    const original = replacesRef.current;
    if (!original) return;
    const key = draftKeyRef.current;
    const subject = composeSnapshotRef.current.subject;
    draftDiscardedRef.current = true;
    stopSaving();
    void (async () => {
      const saved = await getDraft(key).catch(() => null);
      await deleteDraft(key);
      deleteEditedOriginal(original, subject, () => {
        if (saved) void setDraft(saved);
      });
    })();
    (onDiscarded ?? onClose)();
  }, [draftKeyRef, onClose, onDiscarded, stopSaving]);
  /**
   * Editing a scheduled message, Don't schedule: the words as they stand
   * are kept as a plain draft, and the original is not sent
   * (scheduled-undo.ts, keepEditAsDraft). Undo makes it an edit again.
   */
  const keepAsDraft = React.useCallback(() => {
    const original = replacesRef.current;
    if (!original) return;
    const key = draftKeyRef.current;
    const snapshot = composeSnapshotRef.current;
    const changed = editOpenedAs.get(original) !== editText(snapshot);
    replacesRef.current = null;
    setEditingScheduled(null);
    stopSaving();
    persistComposeDraft();
    draftDiscardedRef.current = true;
    keepEditAsDraft(original, snapshot.subject, { draftKey: key, changed }, () => {
      void getDraft(key).then((draft) => {
        if (draft?.kind === "compose") void setDraft({ ...draft, replacesScheduled: original });
      });
    });
    onClose();
  }, [draftKeyRef, onClose, persistComposeDraft, stopSaving]);
  return { armedSendAt, deleteScheduled, discardChanges, discardCompose, draftDiscardedRef, draftReadyRef, draftSaveTimerRef, editingScheduled, floatCompose, keepAsDraft, persistComposeDraft, replacesRef, setArmedSendAt, setEditingScheduled, sigTouchedRef };
}

/** Opening and keeping the draft, where the caret goes, whether the message can be sent, and the assistant. */
export function useComposeDraftLife({
  accounts,
  attachItems,
  attachmentsReady,
  bccList,
  body,
  ccList,
  draftDiscardedRef,
  draftKeyRef,
  draftReadyRef,
  draftSaveTimerRef,
  from,
  fromSettledRef,
  includeSignature,
  persistComposeDraft,
  replaceAttachments,
  replacesRef,
  seed,
  sending,
  setArmedSendAt,
  setBccList,
  setBody,
  setCcList,
  setEditingScheduled,
  setEditorKey,
  setFrom,
  setIncludeSignature,
  setShowBcc,
  setShowCc,
  setSigSettings,
  setSignatureHtml,
  setSubject,
  setToList,
  showBcc,
  showCc,
  sigTouchedRef,
  signatureHtml,
  subject,
  t,
  toList,
}: Pick<ReturnType<typeof useComposeFrom>, "from" | "fromSettledRef" | "setFrom" | "t"> &
  Pick<ReturnType<typeof useComposeContent>, "attachItems" | "attachmentsReady" | "bccList" | "body" | "ccList" | "draftKeyRef" | "includeSignature" | "replaceAttachments" | "sending" | "setBccList" | "setBody" | "setCcList" | "setEditorKey" | "setIncludeSignature" | "setShowBcc" | "setShowCc" | "setSigSettings" | "setSignatureHtml" | "setSubject" | "setToList" | "showBcc" | "showCc" | "signatureHtml" | "subject" | "toList"> &
  Pick<ReturnType<typeof useComposeDraft>, "draftDiscardedRef" | "draftReadyRef" | "draftSaveTimerRef" | "persistComposeDraft" | "replacesRef" | "setArmedSendAt" | "setEditingScheduled" | "sigTouchedRef"> &
  { accounts: ComposeViewProps["accounts"]; seed: ComposeViewProps["seed"] }) {
  /**
   * Where the caret is when the card opens.
   *
   * The subject, on a message that has none. It is the first thing written.
   * If the card opens with nothing focused, the first words go to the page
   * and are lost.
   *
   * A card opened on a stored draft, or on a seed that brought a subject
   * with it, already has one — there the message is what is unfinished, so
   * the caret goes into it instead of landing in the middle of a line
   * somebody has already written.
   *
   * Asked for as a state, and done in the effect below, because what it
   * has to land on may not be there yet: the draft arrives after the card,
   * and loading one swaps the editor for a new one, which would take the
   * focus off whatever had it.
   */
  const [caretGoesTo, setCaretGoesTo] = React.useState<
    "subject" | "body" | null
  >(null);
  const placeCaret = React.useCallback(
    (hasSubject: boolean) => setCaretGoesTo(hasSubject ? "body" : "subject"),
    []
  );
  const fields = { accounts, fromSettledRef, replaceAttachments, setBccList, setBody, setCcList, setEditorKey, setFrom, setIncludeSignature, setShowBcc, setShowCc, setSignatureHtml, setSubject, setToList, sigTouchedRef };
  /**
   * Load the one new-message draft, or stand off it.
   *
   * There is a single slot. A composer opened with a seed is a different
   * message from whatever is in it, so it neither loads it nor writes over it.
   * If it writes over the slot, each click on an address in a message throws
   * away a half-written email.
   */
  React.useEffect(() => {
    let cancelled = false;
    draftReadyRef.current = false;
    draftDiscardedRef.current = false;
    // A seeded composer starts from its seed, not from anything stored. The
    // one exception is a seed that names a draft to continue.
    if (seed && !seed.draftKey) {
      draftReadyRef.current = true;
      placeCaret(Boolean(seed.subject?.trim()));
      return () => {
        cancelled = true;
        if (draftSaveTimerRef.current) {
          clearTimeout(draftSaveTimerRef.current);
          draftSaveTimerRef.current = null;
        }
        if (draftReadyRef.current && !draftDiscardedRef.current) {
          persistComposeDraft();
        }
      };
    }
    // No seed: pick up the draft written before keys existed, so nothing in
    // flight is stranded by this change.
    const loadKey = seed?.draftKey ?? COMPOSE_DRAFT_KEY;
    void getDraft(loadKey).then((raw) => {
      if (cancelled) return;
      if (raw?.kind === "compose") {
        // Write back to where it came from. Saving a loaded draft under a
        // fresh key would leave the original behind and make two of it.
        draftKeyRef.current = loadKey;
        showStoredCompose(raw, fields);
        // Opened with Edit on a scheduled message: its time is on Send.
        if (raw.replacesScheduled) {
          editOpenedAs.set(raw.replacesScheduled, editText(raw));
          replacesRef.current = raw.replacesScheduled;
          setEditingScheduled(raw.replacesScheduled);
          if (Date.parse(raw.replacesScheduled.sendAt) > Date.now()) setArmedSendAt(raw.replacesScheduled.sendAt);
        }
      }
      draftReadyRef.current = true;
      if (!seed?.keepFocus) placeCaret(Boolean(raw?.kind === "compose" && raw.subject?.trim()));
    });
    return () => {
      cancelled = true;
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
      if (draftReadyRef.current && !draftDiscardedRef.current) {
        persistComposeDraft();
      }
    };
    // Mount-only hydrate for this compose session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A draft another program changed shows in the open composer.
  useComposeDraftFromOutside({ ...fields, attachItems, bccList, body, ccList, draftDiscardedRef, draftKeyRef, draftReadyRef, draftSaveTimerRef, from, includeSignature, replacesRef, showBcc, showCc, signatureHtml, subject, toList });
  React.useEffect(() => {
    if (!draftReadyRef.current || draftDiscardedRef.current) return;
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
    draftSaveTimerRef.current = setTimeout(() => {
      draftSaveTimerRef.current = null;
      persistComposeDraft();
    }, 400);
    return () => {
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
    };
  }, [from,
    toList,
    ccList,
    bccList,
    showCc,
    showBcc,
    subject,
    body,
    includeSignature,
    signatureHtml,
    attachItems,
    persistComposeDraft, draftDiscardedRef, draftReadyRef, draftSaveTimerRef]);
  React.useEffect(() => {
    let cancelled = false;
    void fetchSignatureSettings(from)
      .then((s) => {
        if (cancelled) return;
        setSigSettings(s);
        if (!sigTouchedRef.current) {
          setIncludeSignature(s.includeOnNew);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [from, setIncludeSignature, setSigSettings, sigTouchedRef]);
  const bodyText = htmlToPlainText(body);
  const flatTo = flattenRecipientsForSend(toList);
  const flatCc = flattenRecipientsForSend(ccList);
  const flatBcc = emailsOfRecipients(bccList);
  /**
   * Enough of a message to send.
   *
   * A subject counts. Plenty of real mail is a single line in the subject and
   * nothing under it — "Running ten minutes late", "Approved" — and refusing
   * to send one means retyping it into the body to satisfy us.
   */
  /**
   * Somebody to send it to, anywhere on the envelope.
   *
   * A course mail goes to two dozen people in Bcc and to nobody in To,
   * which is what Bcc is for. Counting only To greyed out Send and Open in
   * Outlook on exactly the message Bcc exists for — and the app's own
   * Facilitators page hands the addresses over saying "paste into Bcc".
   */
  const hasRecipient = Boolean(
    flatTo.emails.length || flatCc.emails.length || flatBcc.length
  );
  const canSend =
    Boolean(
      from &&
        hasRecipient &&
        (bodyHasContent(body) || subject.trim() || attachItems.length) &&
        attachmentsReady
    ) && !sending;
  const shortcuts = useMailShortcuts();
  /* A draft of this message, on a build with the team layer. Its
     state lives in the team layer's hook. It has no effects, so its place
     changes no effect order. */
  const {
    draftingReply,
    draftNotes,
    setDraftNotes,
    draftWorking,
    stopDraft,
    draftComposeWithAssist,
  } = useComposeAssistant({
    from,
    bodyText,
    toList,
    ccList,
    subject,
    setBody,
    setEditorKey,
    setSubject,
    t,
  });
  return { bodyText, canSend, caretGoesTo, draftComposeWithAssist, draftNotes, draftWorking, draftingReply, flatBcc, flatCc, flatTo, hasRecipient, setCaretGoesTo, setDraftNotes, shortcuts, stopDraft };
}

/** Sending, the composer's keys, and handing the draft to Outlook. */
export function useComposeSend({
  armedSendAt,
  attachItems,
  attachmentPayload,
  attachmentsReady,
  body,
  bodyText,
  canOpenInOutlook,
  canSend,
  composeRef,
  discardCompose,
  draftKeyRef,
  draftSaveTimerRef,
  flatBcc,
  flatCc,
  flatTo,
  floatCompose,
  floating,
  from,
  handingOver,
  includeSignature,
  onClose,
  onFloat,
  onSending,
  onSent,
  onToggleFocus,
  onUndoSend,
  onUnfloat,
  outlookElsewhere,
  outlookTarget,
  recordSentWatch,
  replacesRef,
  setHandingOver,
  shortcuts,
  sigSettings,
  signatureHtml,
  subject,
  updateRecordsAfterSend,
}: Pick<ReturnType<typeof useComposeFrom>, "canOpenInOutlook" | "from" | "handingOver" | "outlookElsewhere" | "outlookTarget" | "setHandingOver"> &
  Pick<ReturnType<typeof useComposeContent>, "attachItems" | "attachmentPayload" | "attachmentsReady" | "body" | "composeRef" | "draftKeyRef" | "includeSignature" | "sigSettings" | "signatureHtml" | "subject"> &
  Pick<ReturnType<typeof useComposePauseWatch>, "recordSentWatch"> &
  Pick<ReturnType<typeof useComposeDraft>, "armedSendAt" | "discardCompose" | "draftSaveTimerRef" | "floatCompose" | "replacesRef"> &
  Pick<ReturnType<typeof useComposeDraftLife>, "bodyText" | "canSend" | "flatBcc" | "flatCc" | "flatTo" | "shortcuts"> &
  { updateRecordsAfterSend: boolean; floating: ComposeViewProps["floating"]; onClose: ComposeViewProps["onClose"]; onFloat: ComposeViewProps["onFloat"]; onSending: ComposeViewProps["onSending"]; onSent: ComposeViewProps["onSent"]; onToggleFocus: ComposeViewProps["onToggleFocus"]; onUndoSend: ComposeViewProps["onUndoSend"]; onUnfloat: ComposeViewProps["onUnfloat"] }) {
  const send = async (sendAtPicked?: string) => {
    if (!canSend) return;
    // A time Set in the menu goes with the next send, by button or keys.
    const sendAt = sendAtPicked ?? armedSendAt ?? undefined;
    const stop = whySendStops({ files: attachItems, ready: attachmentsReady, editorHtml: body });
    if (stop) {
      toast.error(stop);
      return;
    }
    const attachments = attachmentPayload();
    const bcc = [
      ...flatBcc,
      ...flatTo.bccEmails,
      ...flatCc.bccEmails,
    ];
    const rfcMessageId = newRfcMessageId(from);
    const payload = JSON.stringify({
      account: from,
      to: flatTo.emails,
      cc: flatCc.emails.length ? flatCc.emails : undefined,
      bcc: bcc.length ? [...new Set(bcc)] : undefined,
      subject: subject.trim(),
      body: bodyText,
      html: bodyHasContent(body) ? bodyToEmailHtml(body) : undefined,
      includeSignature,
      // Only a copy the writer changed. Without one the send uses the saved
      // signature, and the message is the same as before copies existed.
      signatureHtml: signatureHtml ?? undefined,
      attachments: attachments.length ? attachments : undefined,
      rfcMessageId,
      sendAt,
    });

    /**
     * The message going out, once nobody has taken it back.
     *
     * Runs after this composer has closed, and after it has unmounted, so it
     * holds everything it needs. The draft is only dropped here: until the
     * mail is away it is what the reader gets back.
     */
    // A message for later stands in the Scheduled group from the moment
    // Send is pressed, while Undo is still offered (scheduled-events.ts).
    const pendingId = sendAt
      ? showPendingScheduled({
          sendAt,
          account: from,
          threadId: "",
          toName: flatTo.emails[0] ?? "",
          subject: subject.trim(),
          bodyText,
          to: flatTo.emails,
          cc: flatCc.emails,
          status: "waiting",
        }, replacesRef.current)
      : null;
    // Its row in Drafts, by the key this composer writes under.
    const draftRow = localDraftRowKey(draftKeyRef.current);
    const deliver = async () => {
      try {
        // An edit of a scheduled message: see lib/mail/scheduled-replace.
        if (replacesRef.current) {
          await takeOffScheduledOriginal(replacesRef.current);
          replacesRef.current = null;
        }
        const res = await apiJson<{ queued?: boolean; threadId?: string; rfcMessageId?: string }>("/api/mail/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
        recordSentWatch({ account: from, threadId: res.threadId, rfcMessageId: res.rfcMessageId || rfcMessageId, subject: subject.trim(), to: flatTo.emails });
        // After the send, not inside it, as on a reply (team-layer `startTeamFollowUp`).
        // The new thread holds only this message, which `sent` carries.
        if (updateRecordsAfterSend) {
          startTeamFollowUp({
            origin: { account: from, threadId: res.threadId ?? "" },
            sent: { to: flatTo.emails, cc: flatCc.emails, subject: subject.trim(), body: bodyText },
            attachments: [],
          });
        }
        // A message for later had its notice in the Undo pill: one is enough.
        if (pendingId) settlePendingScheduled(pendingId);
        if (!sendAt) {
          sayDone(mailSay(res.queued && typeof navigator !== "undefined" && navigator.onLine === false ? "waitingForConnection" : "sent"));
        }
        onSent?.(from);
        // The key this composer writes under, which is not the shared one:
        // deleting that instead left the real draft behind after every send.
        void deleteDraft(draftKeyRef.current).finally(() => unhideDraftRows([draftRow]));
      } catch (err) {
        /* Retry re-runs this same closure: the payload was captured whole
           when Send was pressed, so it needs nothing from the composer,
           which closed before the count ran out. The draft is still there
           until a send succeeds, so nothing is lost either way. */
        if (pendingId) dropPendingScheduled(pendingId);
        // The reader read that the original is gone: Retry sends this one.
        if (err instanceof ScheduledOriginalGone) replacesRef.current = null;
        // Not sent: the draft is still there, so its row comes back.
        unhideDraftRows([draftRow]);
        const firstTo = flatTo.emails[0] ?? "the recipient";
        toast.error(`Your message to ${firstTo} did not send`, {
          description: plainMailError(err),
          duration: 15_000,
          action: { label: "Retry", onClick: () => void deliver() },
        });
      }
    };

    // The composer is finished with either way, so it closes now. The draft
    // stays until `deliver` runs, which is what Undo comes back to.
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    onSending?.();
    onClose();
    // The draft leaves Drafts now, not when the Undo time is over: it is
    // sent, or scheduled, as far as the reader can see. Undo brings its
    // row back, and so does a send that fails (2026-10-31).
    hideDraftRows([draftRow]);
    // A message for later is held the same few seconds: Undo puts it back
    // in the composer before anything is scheduled.
    const notice = sendAt ? await sendLaterNotice(from, formatSnoozeWakeLabel(sendAt)) : "";
    sendWithUndo({
      object: subject,
      ...(sendAt ? { label: () => notice } : null),
      onSend: () => void deliver(),
      // With the key, because a composer opened with nothing looks for the
      // shared draft and this one was written under its own.
      onUndo: () => {
        if (pendingId) dropPendingScheduled(pendingId);
        unhideDraftRows([draftRow]);
        onUndoSend?.(draftKeyRef.current);
      },
    });
  };
  /**
   * Send, focus-message, and float-message from inside the message being written.
   *
   * The thread's other shortcuts stand down whenever the focus is in a field,
   * so a reply can contain the letter R. These have to work from exactly
   * there, so the composer listens for them itself. `send` guards its own
   * preconditions, so a press with nothing to send does nothing. Focus uses
   * the same toggle the button calls. Float uses the same toggle the card
   * button calls.
   */
  const sendShortcutRef = React.useRef(send);
  const focusMessageShortcutRef = React.useRef(onToggleFocus);
  const floatMessageShortcutRef = React.useRef<() => void>(() => {});
  const discardShortcutRef = React.useRef(discardCompose);
  React.useInsertionEffect(() => {
    sendShortcutRef.current = send;
    focusMessageShortcutRef.current = onToggleFocus;
    floatMessageShortcutRef.current = () => {
      if (floating) onUnfloat?.();
      else if (onFloat) floatCompose();
    };
    discardShortcutRef.current = discardCompose;
  });
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const sendHit = shortcutMatchesEvent(event, shortcuts.send);
      const focusHit = shortcutMatchesEvent(event, shortcuts.focusMessage);
      const floatHit = shortcutMatchesEvent(event, shortcuts.floatMessage);
      /*
        The delete key means this message, because this message is what
        is on screen. It reached nothing before: the reader pane holds
        that shortcut and the reader pane is not mounted while a message
        is being written, so a draft opened from the list answered the
        key with silence.

        Only from outside a field. Backspace inside the words is a
        backspace, which is the whole reason this one is guarded and the
        send key is not.
      */
      if (shortcutMatchesEvent(event, shortcuts.delete)) {
        const active = document.activeElement as HTMLElement | null;
        if (active?.closest(TYPING_TARGET)) {
          return;
        }
        // This draft's row in the Drafts list counts as here: the arrow
        // keys and a discard leave the caret on it, ready for the next press.
        const key = draftKeyRef.current;
        const onOwnRow = Boolean(
          key && !floating && active?.closest(`[data-draft-key="${CSS.escape(key)}"]`)
        );
        if (
          !onOwnRow &&
          !sendsFromHere({
            caretHere: Boolean(composeRef.current?.contains(active)),
            caretNowhere: !active || active === document.body,
            floating: Boolean(floating),
          })
        ) {
          return;
        }
        event.preventDefault();
        if (event.repeat) return;
        discardShortcutRef.current();
        return;
      }
      if (!sendHit && !focusHit && !floatHit) return;
      if (floatHit) {
        if (
          !sendsFromHere({
            caretHere: Boolean(
              composeRef.current?.contains(document.activeElement)
            ),
            caretNowhere:
              !document.activeElement ||
              document.activeElement === document.body,
            floating: Boolean(floating),
          })
        ) {
          return;
        }
        event.preventDefault();
        if (event.repeat) return;
        floatMessageShortcutRef.current();
        return;
      }
      event.preventDefault();
      if (focusHit) {
        if (event.repeat) return;
        focusMessageShortcutRef.current?.();
        return;
      }
      void sendShortcutRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcuts, floating, composeRef]);
  /** Finish this one in Outlook: the draft is made in the mailbox, not sent. */
  const openInOutlook = async () => {
    if (!canOpenInOutlook || handingOver) return;
    const stop = whySendStops({ files: attachItems, ready: attachmentsReady, editorHtml: body });
    if (stop) {
      toast.error(stop);
      return;
    }
    const attachments = attachmentPayload();
    const bcc = [...flatBcc, ...flatTo.bccEmails, ...flatCc.bccEmails];
    setHandingOver(true);
    try {
      // No mailbox of ours to write into — see the reply box, which explains
      // why that is the ordinary case rather than the odd one.
      if (!outlookTarget) {
        const html = bodyHasContent(body) ? bodyToEmailHtml(body) : "";
        // Outlook puts its own signature on what it opens, so ours does not
        // go over with the words — see withoutTrailingSignature.
        const carrying = withoutTrailingSignature(
          { html: html || bodyText, text: bodyText },
          htmlToPlainText(sigSettings?.signature ?? "")
        );
        // Outlook makes the draft itself, with the files attached. Only
        // when it cannot be asked does a new Outlook message open, with
        // the words in the URL or on the pasteboard.
        const opened = await openReplyInOutlook({
          own: carrying,
          history: null,
          anchor: null,
          threadSubject: "",
          subject: subject.trim(),
          from,
          to: flatTo.emails,
          // A copy back to the mailbox it was written from, so what goes
          // out from Outlook lands in this app's mail too.
          cc: ccBackToSelf({
            from: from,
            to: flatTo.emails,
            cc: flatCc.emails,
          }),
          bcc,
          files: attachments,
        });
        if (opened === "draft" || opened === "replyDraft") {
          toast.success(mailSay("outlookDraftMade"));
          return;
        }
        /*
          The files, which a mailto: cannot carry.

          Without this, the message opens in Outlook without its attachments
          and nothing says so. They go to the downloads folder with the file
          manager pointed at them, and the toast says where they are. If
          there is nowhere to put them, the toast says that they did not travel.
        */
        const savedFiles = await saveAttachmentsForHandover(attachments);
        toast.success(
          opened === "url" ? mailSay("outlookIsOpen") : mailSay("outlookIsOpenPaste", { key: formatShortcut({ key: "v", meta: true }) }),
          attachments.length
            ? {
                description: savedFiles
                  ? mailSay("outlookFilesInDownloads", {
                      count: `${savedFiles} file${savedFiles === 1 ? "" : "s"}`,
                    })
                  : mailSay("outlookFilesLeftBehind", {
                      count: `${attachments.length} file${attachments.length === 1 ? "" : "s"}`,
                    }),
                duration: 12_000,
              }
            : undefined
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
          bcc: bcc.length ? [...new Set(bcc)] : undefined,
          subject: subject.trim(),
          body: bodyText,
          html: bodyHasContent(body) ? bodyToEmailHtml(body) : undefined,
          // The signature belongs to the mailbox it is sent from, and that
          // mailbox will add its own.
          includeSignature: outlookElsewhere ? false : includeSignature,
          signatureHtml: outlookElsewhere ? undefined : (signatureHtml ?? undefined),
          attachments: attachments.length ? attachments : undefined,
        }),
      });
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
      void markDraftHandedOver(draftKeyRef.current, from);
      /* The same offer the reply box makes: a handover is not a send, so
         the copy here would sit in Drafts for ever otherwise. */
      toast.success(landed, {
        ...(refused ? { description: refused } : null),
        duration: 12_000,
        action: {
          label: mailSay("discardTheCopyHere"),
          onClick: () => discardCompose(),
        },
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
  };
  return { openInOutlook, send };
}

/** The form's rows and inputs, the subject's keys, and the floating card's size. */
export function useComposeForm({
  caretGoesTo,
  composeRef,
  editorKey,
  setCaretGoesTo,
  subject,
  zoom,
}: Pick<ReturnType<typeof useComposeContent>, "composeRef" | "editorKey" | "subject"> &
  Pick<ReturnType<typeof useComposeDraftLife>, "caretGoesTo" | "setCaretGoesTo"> &
  { zoom: ComposeViewProps["zoom"] }) {
  /* px-4 and a narrower label column: "From" and "To" are four letters and
     two, and sixty-four pixels of nothing after them pushed every address
     into the middle of the window. */
  const rowClass =
    "flex shrink-0 items-start gap-2 border-b border-stone-200 px-4 py-2.5";
  const labelClass = "w-10 shrink-0 pt-0.5 text-[15px] text-stone-500";
  /** Where Tab goes from To: the next thing to fill in, not the Cc button. */
  const ccInputRef = React.useRef<HTMLInputElement | null>(null);
  const subjectInputRef = React.useRef<HTMLTextAreaElement | null>(null);
  /**
   * Tab out of the last recipient field lands in the message.
   *
   * The subject is the heading and sits above From. If Tab goes to the
   * subject, focus walks back up the card past everything that is already
   * filled in. Quill has no focus on its handle, so the editor is found the way
   * the thread composer finds it.
   */
  const focusBody = React.useCallback(() => {
    composeRef.current?.querySelector<HTMLElement>(".ql-editor")?.focus();
  }, [composeRef]);
  const fromSelectRef = React.useRef<HTMLButtonElement | null>(null);
  const toInputRef = React.useRef<HTMLInputElement | null>(null);
  /**
   * Tab out of the subject goes on down the card.
   *
   * The heading shares its row with the focus-mode button, so that button
   * is the next thing in the document and Tab landed on it — a control
   * that rearranges the window, in the middle of filling one in. The next
   * thing to fill in is From, or To when there is only one account to send
   * from and no From to land on.
   */
  const onSubjectKeyDown = (event: React.KeyboardEvent) => {
    // The subject wraps, but it is still one line of text. Enter would put
    // a real break in it, so it goes to the message instead.
    if (event.key === "Enter") {
      event.preventDefault();
      focusBody();
      return;
    }
    if (event.key !== "Tab" || event.shiftKey) return;
    const next = fromSelectRef.current ?? toInputRef.current;
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  /**
   * Put the caret where the card asked for it, once there is something to
   * put it in.
   *
   * Keyed on the editor as well, so a draft loading — which remounts it —
   * is followed rather than lost. Cleared as soon as it lands, so nothing
   * here steals the focus back from the reader afterwards.
   */
  React.useEffect(() => {
    if (!caretGoesTo) return;
    if (caretGoesTo === "subject") {
      const el = subjectInputRef.current;
      if (!el) return;
      el.focus();
      setCaretGoesTo(null);
      return;
    }
    const editor = composeRef.current?.querySelector<HTMLElement>(".ql-editor");
    if (!editor) return;
    // Unless the reader got there first. The editor is a chunk of its own
    // and can arrive late; by then the caret may be somewhere they put it.
    const active = document.activeElement;
    if (active && active !== document.body && composeRef.current?.contains(active)) {
      setCaretGoesTo(null);
      return;
    }
    editor.focus();
    setCaretGoesTo(null);
  }, [caretGoesTo, editorKey, composeRef, setCaretGoesTo]);
  const cardShellRef = React.useRef<HTMLDivElement>(null);
  const [cardW, setCardW] = React.useState(720);
  const [cardH, setCardH] = React.useState<number | null>(null);
  /** Drag the card's right / bottom / corner edges to resize. */
  const startCardResize = React.useCallback(
    (edge: "e" | "s" | "se") => (event: React.PointerEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const shell = cardShellRef.current;
      if (!shell) return;
      // Screen deltas ÷ zoom → pre-zoom layout sizes. Width uses ×2 because
      // the card is centered (mx-auto): each side moves half the width change.
      const z = zoom || 1;
      const startX = event.clientX;
      const startY = event.clientY;
      const startW = cardW;
      const startH =
        cardH ?? shell.getBoundingClientRect().height / z;
      const minW = 480;
      const minH = 360;
      const maxW = Math.max(
        minW,
        ((composeRef.current?.clientWidth ?? window.innerWidth) - 48) / z
      );
      const maxH = Math.max(
        minH,
        ((composeRef.current?.clientHeight ?? window.innerHeight) - 48) / z
      );

      document.body.style.cursor =
        edge === "e" ? "ew-resize" : edge === "s" ? "ns-resize" : "nwse-resize";
      document.body.style.userSelect = "none";

      const onMove = (e: PointerEvent) => {
        if (edge === "e" || edge === "se") {
          setCardW(
            Math.min(
              maxW,
              Math.max(minW, startW + (2 * (e.clientX - startX)) / z)
            )
          );
        }
        if (edge === "s" || edge === "se") {
          setCardH(
            Math.min(
              maxH,
              Math.max(minH, startH + (e.clientY - startY) / z)
            )
          );
        }
      };
      startPointerDrag(
        { handle: event.currentTarget as HTMLElement, pointerId: event.pointerId },
        { onMove }
      );
    },
    [zoom, cardW, cardH, composeRef]
  );
  /**
   * The subject grows to a second line, and stops there.
   *
   * The box is a textarea, so the words wrap. If a long subject scrolls
   * sideways out of its box, it hides the end of the line that the other
   * person triages by. Two lines is the limit, because more than two
   * pushes the message itself down the card.
   *
   * A subject too long for two lines is set smaller until it fits. The
   * whole line stays in sight that way. Below the minimum size the words
   * stop shrinking and the box scrolls, which only a very long subject
   * reaches.
   *
   * Re-measured on the card width, because a narrower card wraps earlier.
   */
  React.useLayoutEffect(() => {
    const el = subjectInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    let size = SUBJECT_MAX_PX;
    let line = 0;
    let full = 0;
    for (;;) {
      line = Math.round(size * SUBJECT_LINE_RATIO);
      el.style.fontSize = `${size}px`;
      el.style.lineHeight = `${line}px`;
      full = el.scrollHeight;
      if (full <= line * SUBJECT_MAX_LINES || size <= SUBJECT_MIN_PX) break;
      size -= 1;
    }
    const max = line * SUBJECT_MAX_LINES;
    el.style.height = `${Math.min(full, max)}px`;
    el.style.overflowY = full > max ? "auto" : "hidden";
  }, [subject, cardW]);
  return { cardH, cardShellRef, cardW, ccInputRef, focusBody, fromSelectRef, labelClass, onSubjectKeyDown, rowClass, startCardResize, subjectInputRef, toInputRef };
}
