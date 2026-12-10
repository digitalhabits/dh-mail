"use client";

/*
 * The new-message composer and a draft that another program wrote
 * (lib/mail/draft-from-outside). Off use-compose-view, which is at its
 * line limit.
 *
 * A change to the open draft shows in the composer when the composer holds
 * nothing the person changed. A delete from outside is not followed here:
 * the composer stays open, and its next save keeps the message.
 */

import * as React from "react";

import { composeFromDefault } from "@/lib/mail/compose-from";
import type { MailRecipient } from "@/lib/mail/contact-list-types";
import { onDraftFromOutside, whatToDoWith } from "@/lib/mail/draft-from-outside";
import {
  isComposeDraftEmpty,
  readyAttachmentsForDraft,
  type ComposeMailDraft,
  type DraftAttachmentSnapshot,
} from "@/lib/mail/local-drafts";

/** What puts a stored draft in the composer's fields. */
type ComposeFields = {
  accounts: Parameters<typeof composeFromDefault>[0];
  fromSettledRef: { current: boolean };
  sigTouchedRef: { current: boolean };
  replaceAttachments: (files: DraftAttachmentSnapshot[]) => void;
  setBccList: (v: MailRecipient[]) => void;
  setBody: (v: string) => void;
  setCcList: (v: MailRecipient[]) => void;
  setEditorKey: (next: (k: number) => number) => void;
  setFrom: (v: string) => void;
  setIncludeSignature: (v: boolean) => void;
  setShowBcc: (v: boolean) => void;
  setShowCc: (v: boolean) => void;
  setSignatureHtml: (v: string | null) => void;
  setSubject: (v: string) => void;
  setToList: (v: MailRecipient[]) => void;
};

/** Put a stored draft in the composer. New words make a new editor. */
export function showStoredCompose(raw: ComposeMailDraft, s: ComposeFields): void {
  // The draft's own address wins: it was chosen for this message.
  // Only a draft that never recorded one falls back to the default.
  s.fromSettledRef.current = true;
  s.setFrom(raw.from || composeFromDefault(s.accounts));
  s.setToList(raw.toList);
  s.setCcList(raw.ccList);
  s.setBccList(raw.bccList);
  s.setShowCc(raw.showCc);
  s.setShowBcc(raw.showBcc);
  s.setSubject(raw.subject);
  s.setBody(raw.body);
  s.setIncludeSignature(raw.includeSignature);
  s.setSignatureHtml(raw.signatureHtml ?? null);
  s.replaceAttachments(raw.attachments);
  s.setEditorKey((k) => k + 1);
  s.sigTouchedRef.current = true;
}

type Held = ComposeFields & {
  attachItems: Parameters<typeof readyAttachmentsForDraft>[0];
  bccList: MailRecipient[];
  body: string;
  ccList: MailRecipient[];
  draftDiscardedRef: { current: boolean };
  draftKeyRef: { current: string };
  draftReadyRef: { current: boolean };
  draftSaveTimerRef: { current: ReturnType<typeof setTimeout> | null };
  from: string;
  includeSignature: boolean;
  /** Set while the composer edits a scheduled message. That one is the person's. */
  replacesRef: { current: unknown };
  showBcc: boolean;
  showCc: boolean;
  signatureHtml: string | null;
  subject: string;
  toList: MailRecipient[];
};

/** Call it after the effect that loads the draft. */
export function useComposeDraftFromOutside(held: Held): void {
  const heldRef = React.useRef(held);
  React.useEffect(() => {
    heldRef.current = held;
  });
  React.useEffect(() => {
    return onDraftFromOutside(
      () => heldRef.current.draftKeyRef.current,
      (change) => {
        const now = heldRef.current;
        if (!now.draftReadyRef.current || now.draftDiscardedRef.current || now.replacesRef.current) return;
        const mine: ComposeMailDraft = {
          key: now.draftKeyRef.current,
          kind: "compose",
          from: now.from,
          subject: now.subject,
          body: now.body,
          toList: now.toList,
          ccList: now.ccList,
          bccList: now.bccList,
          showCc: now.showCc,
          showBcc: now.showBcc,
          includeSignature: now.includeSignature,
          ...(now.signatureHtml != null ? { signatureHtml: now.signatureHtml } : null),
          attachments: readyAttachmentsForDraft(now.attachItems),
          updatedAt: Date.now(),
        };
        const what = whatToDoWith(isComposeDraftEmpty(mine) ? null : mine, change);
        if (what !== "take" || change.draft?.kind !== "compose") return;
        if (now.draftSaveTimerRef.current) {
          clearTimeout(now.draftSaveTimerRef.current);
          now.draftSaveTimerRef.current = null;
        }
        showStoredCompose(change.draft, now);
      }
    );
  }, []);
}
