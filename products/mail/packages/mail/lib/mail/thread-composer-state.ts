/*
 * The state of the thread composer, as a pure reducer: what the message
 * being written holds, and the two ways it changes. No React in here. The
 * hooks that use it are in components/mail/use-thread-composer.ts.
 */

import { recipientsFromEmails, type MailRecipient } from "@/lib/mail/contact-list-types";
import type { ThreadComposerMode as ComposerMode } from "@/lib/mail/local-drafts";
import type { ScheduledOriginal } from "@/lib/mail/scheduled-replace";

export type ComposerState = {
  /**
   * Reply (sender only), reply-all, or forward; null while the composer is
   * closed. Recipients are always visible and editable once it opens, so no
   * mode can quietly widen the audience.
   */
  mode: ComposerMode | null;
  /** The words, as the editor's HTML. */
  reply: string;
  /**
   * Remounts the editor (feeding Quill's HTML back as a controlled value
   * makes it re-parse on every keystroke and eat trailing spaces).
   */
  editorKey: number;
  /**
   * The subject this composer will send, when it is not the thread's own.
   *
   * A forward always shows the row — it is usually the start of something
   * else. A reply shows it only when asked, because a reply's subject is
   * the thread's and changing it is the rare case; the row would otherwise
   * stand over every reply saying what the reader already knows.
   */
  subjectDraft: string;
  subjectOpen: boolean;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  showCc: boolean;
  /** Blind copies. The row shows once asked for, or when it has someone. */
  bccList: MailRecipient[];
  showBcc: boolean;
  /**
   * Recipients show as a compact "Replying to …" line; clicking it expands
   * the full chip editors.
   */
  editRecipients: boolean;
  includeSignature: boolean;
  /**
   * This message's own copy of the signature, as the editor's HTML. Null
   * until the writer changes the signature under the message: the saved
   * signature of `fromAccount` then goes out. See editable-signature.tsx.
   */
  signatureHtml: string | null;
  /** Which mailbox the reply goes out from; defaults to the thread's account. */
  fromAccount: string;
  /** Hide the thread and grow the reply/forward composer to fill the pane. */
  replyFocus: boolean;
  /**
   * The message a reply or a forward quotes.
   *
   * The newest one, unless the reader picked one from its hover actions. A
   * reply to something said three messages back should quote that, not
   * whatever happens to be last.
   */
  quoteMessageId: string | null;
  /**
   * Opened with Edit on a scheduled reply: the one that this message
   * replaces when it is sent, and not before (lib/mail/scheduled-replace).
   * It goes with the words, to Undo and to the stored draft. If it is lost,
   * the edited reply goes and the original goes too, at its time.
   */
  replacesScheduled: ScheduledOriginal | null;
  showPreview: boolean;
  /** Per-send: the team layer updates its records after this reply goes out. */
  updateRecordsAfterSend: boolean;
  /**
   * The "Discard draft?" question is open. Escape asks it; the bin does not.
   * "andTrash" when Delete asked it: the conversation goes too (see
   * use-thread-keys).
   */
  confirmDiscard: boolean | "andTrash";
};

/** A field of the composer that a control writes by itself. */
export type EditableField = Exclude<keyof ComposerState, "editorKey">;

/** Some fields of the composer, written in one step. */
export type ComposerPatch = Partial<Omit<ComposerState, "editorKey">>;

export type ComposerAction =
  | {
      type: "edit";
      field: EditableField;
      value: unknown | ((previous: never) => unknown);
    }
  | { type: "patch"; patch: ComposerPatch };

export function composerReducer(
  state: ComposerState,
  action: ComposerAction
): ComposerState {
  if (action.type === "edit") {
    const previous = state[action.field];
    const next =
      typeof action.value === "function"
        ? (action.value as (p: typeof previous) => typeof previous)(previous)
        : action.value;
    // The same value is the same state, so React skips the render, as it
    // does for a useState setter.
    if (Object.is(next, previous)) return state;
    return { ...state, [action.field]: next };
  }
  return {
    ...state,
    ...action.patch,
    // Words that come from outside the editor need a new editor: it takes
    // its words from defaultValue when it mounts. Every patch that writes
    // the words gets one, so no caller can forget it.
    editorKey: "reply" in action.patch ? state.editorKey + 1 : state.editorKey,
  };
}

/** A closed, empty composer that sends from the thread's own mailbox. */
export function initialComposerState(fromAccount: string): ComposerState {
  return {
    mode: null,
    reply: "",
    editorKey: 0,
    subjectDraft: "",
    subjectOpen: false,
    toList: [],
    ccList: [],
    showCc: false,
    bccList: [],
    showBcc: false,
    editRecipients: false,
    includeSignature: false,
    signatureHtml: null,
    fromAccount,
    replyFocus: false,
    quoteMessageId: null,
    replacesScheduled: null,
    showPreview: false,
    updateRecordsAfterSend: false,
    confirmDiscard: false,
  };
}

/**
 * A whole message, to put in the composer.
 *
 * The fields with a question mark stay as they are when the snapshot does
 * not name them. The sites differ in exactly those fields, and this hook
 * keeps each site as it was.
 */
export type ComposerSnapshot = {
  mode: ComposerMode | null;
  reply: string;
  /** The subject the writer set. Empty means the thread's own. */
  subject: string;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  showCc: boolean;
  /** None when not named: a new message starts with no blind copies. */
  bccList?: MailRecipient[];
  showBcc?: boolean;
  editRecipients: boolean;
  includeSignature: boolean;
  /** None when not named: the saved signature, unchanged. */
  signatureHtml?: string | null;
  fromAccount: string;
  replyFocus?: boolean;
  quoteMessageId?: string | null;
  /** None when not named: a message replaces no other. */
  replacesScheduled?: ScheduledOriginal | null;
  showPreview?: boolean;
  updateRecordsAfterSend?: boolean;
};

/** The fields that a snapshot writes. The row is open when it has a subject. */
export function snapshotPatch(snapshot: ComposerSnapshot): ComposerPatch {
  const { subject, ...fields } = snapshot;
  const patch: ComposerPatch = {
    ...fields,
    // Never carried over from the message before: see the type.
    bccList: snapshot.bccList ?? [],
    // A copy of the signature belongs to the message it was changed in.
    signatureHtml: snapshot.signatureHtml ?? null,
    replacesScheduled: snapshot.replacesScheduled ?? null,
    showBcc: snapshot.showBcc ?? Boolean(snapshot.bccList?.length),
    subjectDraft: subject,
    // With the row open, because a subject that is not the thread's is
    // one the writer set and has to be able to see.
    subjectOpen: Boolean(subject.trim()),
  };
  // A field that is named but undefined must not write `undefined`.
  for (const key of Object.keys(patch) as (keyof ComposerPatch)[]) {
    if (patch[key] === undefined) delete patch[key];
  }
  return patch;
}

/**
 * What Reply or Reply all puts in the composer from the thread: To and Cc,
 * and the From when the conversation was last answered from another of the
 * reader's mailboxes (`reply.from`, local-thread.ts).
 */
export function replyFields(
  reply: { to: string[]; cc: string[]; allTo?: string[]; allCc?: string[]; from?: string } | undefined,
  all: boolean
): Pick<ComposerState, "toList" | "ccList"> & { fromAccount?: string } {
  return {
    toList: recipientsFromEmails(all ? (reply?.allTo ?? []) : (reply?.to ?? [])),
    ccList: recipientsFromEmails(all ? (reply?.allCc ?? []) : (reply?.cc ?? [])),
    ...(reply?.from ? { fromAccount: reply.from } : null),
  };
}
