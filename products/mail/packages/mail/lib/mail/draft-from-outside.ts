/**
 * A draft that another program wrote while a composer may have it open.
 *
 * The drafts folder (components/mail/use-drafts-inbox) and the requests of
 * the tool for agents (components/mail/agent-requests) write to the draft
 * store. A composer reads the store only when it opens. So a draft that was
 * made or changed while its thread was open did not show, and the
 * composer's next save put the old words back.
 *
 * The writer says here what it did. An open composer hears it and decides
 * with `whatToDoWith`: it takes the new draft only when it holds nothing
 * the person changed. Words the person typed and the store does not have
 * yet are theirs, and the composer's save keeps them.
 *
 * Only inside one window. A reply in a window of its own does not hear it.
 *
 * No React and no storage here, so a suite can read it.
 */

import { draftFingerprint } from "@/lib/mail/agent-drafts";
import type { MailDraft } from "@/lib/mail/local-drafts";

export type DraftFromOutside = {
  key: string;
  /** The draft as it is stored now. Null: it was deleted. */
  draft: MailDraft | null;
  /** The fingerprint of the stored draft before the write. Null: there was none. */
  was: string | null;
};

type Listener = (change: DraftFromOutside) => void;

const listeners = new Set<Listener>();

/** Tell the open composers. Call it after the store has the write. */
export function announceDraftFromOutside(change: DraftFromOutside): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch (err) {
      console.warn("[mail] a composer could not take a draft from outside:", err);
    }
  }
}

/** Hear the writes to the draft with this key. Returns the function that stops it. */
export function onDraftFromOutside(key: () => string, listener: Listener): () => void {
  const own: Listener = (change) => {
    if (change.key === key()) listener(change);
  };
  listeners.add(own);
  return () => {
    listeners.delete(own);
  };
}

/**
 * What a composer does with a write from outside.
 *
 * `held` is the draft as the composer would save it now. Null: the composer
 * is closed, or it is open and says nothing.
 *
 * - `take`: show the new draft.
 * - `close`: the draft was deleted, so shut the composer.
 * - `leave`: do nothing. The person changed the message, or the draft is
 *   open in another place (the floating card or a window of its own).
 */
export function whatToDoWith(held: MailDraft | null, change: DraftFromOutside): "take" | "close" | "leave" {
  if (!held) {
    // A stored draft that is not open here is open in another place.
    return change.draft && change.was === null ? "take" : "leave";
  }
  if (change.was === null || draftFingerprint(held) !== change.was) return "leave";
  return change.draft ? "take" : "close";
}
