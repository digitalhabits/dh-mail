/**
 * Which stored messages a paused mailbox holds back, by the rule that the
 * open conversation uses. An action on the conversation leaves them alone:
 * see `heldBackIds`.
 */

import { mailboxAddresses } from "@/lib/mail/exchange-own-addresses";
import { pauseCutOffForThread, shownUnderCutOff } from "@/lib/mail/pause-cut-off";
import { isSenderWatchedBySinglePerson, isStoredThreadWatchedByPerson } from "@/lib/mail/pause-watch";
import { mailStore } from "@/lib/mail/store";
import type { MailStoredMessage } from "@/lib/mail/store/types";
import { normalizeEmail } from "@/lib/own-addresses";

type Row = MailStoredMessage & { copy?: { account: string; threadId: string } };

/**
 * Whether a stored message is the mailbox's own: a draft, a message it
 * sent (the Sent label), or one from its own address. The store's search
 * and lists use the same rule (read.rs, `before_cut_off`).
 *
 * Not "any address of the organisation", as the bubbles' side uses: that
 * made a colleague's reply the reader's own, so a pause never held it
 * back in the open conversation, while the search did (2026-11-12).
 */
function ownInMailbox(row: Row, mailbox: string): boolean {
  if (row.isDraft) return true;
  if (row.labels?.some((label) => label === "SENT" || label === "DRAFT")) return true;
  const sender = normalizeEmail(row.fromEmail);
  return mailboxAddresses(mailbox).includes(sender);
}

/**
 * The thread as a paused mailbox held it: no message that came in after
 * the pause's cut-off (lib/mail/pause-cut-off.ts). Each row by its own
 * mailbox, so a copy in a mailbox that is not paused still shows. The
 * mailbox's own messages and drafts always show.
 */
export function withoutHeldBack<T extends Row>(account: string, rows: T[]): T[] {
  if (isStoredThreadWatchedByPerson(account, rows)) return rows;
  const cuts = new Map<string, number | null>();
  const cutFor = (mailbox: string, tid: string) => {
    const key = `${mailbox.toLowerCase()}|${tid}`;
    if (!cuts.has(key)) cuts.set(key, pauseCutOffForThread(mailbox, tid));
    return cuts.get(key) ?? null;
  };
  const openThreadId = rows.find((r) => !r.copy)?.threadId ?? rows[0]?.threadId ?? "";
  const openCut = openThreadId ? cutFor(account, openThreadId) : null;
  return rows.filter((r) => {
    if (isSenderWatchedBySinglePerson(r.fromEmail)) return true;
    const owner = r.copy?.account ?? account;
    const tid = r.copy?.threadId ?? r.threadId;
    if (!shownUnderCutOff({ sentAt: r.sentAt, own: ownInMailbox(r, owner) }, cutFor(owner, tid))) {
      return false;
    }
    if (openCut != null && normalizeEmail(owner) !== normalizeEmail(account)) {
      const ownInOpen = normalizeEmail(r.fromEmail) === normalizeEmail(account);
      if (!shownUnderCutOff({ sentAt: r.sentAt, own: ownInOpen }, openCut)) {
        return false;
      }
    }
    return true;
  });
}

/** What puts a conversation away, and so out of the inbox. */
const PUTS_AWAY = new Set(["archive", "trash", "junk", "move", "snooze"]);

/**
 * The messages that an action must not take, because a pause hides them.
 *
 * Archive took the whole conversation, also a reply that came in during the
 * pause. The reader had not seen that reply, and after the pause it was not
 * in the inbox. It now stays there. Empty for an action that puts nothing
 * away, and for a mailbox that is not paused.
 */
export async function heldBackIds(account: string, threadId: string, kind: string): Promise<string[]> {
  if (!PUTS_AWAY.has(kind) || !threadId || pauseCutOffForThread(account, threadId) == null) return [];
  const rows = await mailStore().messages.thread(account, threadId);
  const shown = new Set(withoutHeldBack(account, rows));
  return rows.filter((r) => !shown.has(r)).map((r) => r.messageId);
}
