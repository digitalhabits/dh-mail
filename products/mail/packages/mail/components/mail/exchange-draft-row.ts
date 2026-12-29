"use client";

/*
 * Which draft a row with the "Exchange" badge stands for.
 *
 * The server's copy of a draft kept here gets a new id each time it is
 * saved. A row read before the save holds the old id, and that id opens an
 * empty thread. So the row is looked up when it is opened: the draft here
 * wins, because it has the newest words.
 */

import { localDraftRow } from "@/components/mail/local-draft-row";
import { announceDraftCopies, exchangeDraftKeyOf } from "@/lib/mail/exchange-drafts";
import { getDraft, listMailDrafts } from "@/lib/mail/local-drafts";
import { mailStore } from "@/lib/mail/store";
import type { MailDraftRow } from "@/lib/mail/types";

const addresses = (row: MailDraftRow) => row.to.map((a) => a.trim().toLowerCase()).sort().join(",");

/** The same message: its mailbox, its subject and who it is to. */
function sameMessage(a: MailDraftRow, b: MailDraftRow): boolean {
  return (
    a.account.toLowerCase() === b.account.toLowerCase() &&
    a.subject.trim() === b.subject.trim() &&
    addresses(a) === addresses(b)
  );
}

/** Whether the mailbox still has the row's message. Yes when it cannot be told. */
async function isInMailbox(row: MailDraftRow): Promise<boolean> {
  if (!row.threadId) return false;
  try {
    const messages = await mailStore().messages.thread(row.account.toLowerCase(), row.threadId);
    return messages.some((m) => m.messageId === row.id);
  } catch {
    return true;
  }
}

/**
 * The row to open for this one: the draft here that it is a copy of, itself,
 * or null when the draft is gone. Only an Exchange row is looked up.
 */
export async function draftRowToOpen(row: MailDraftRow): Promise<MailDraftRow | null> {
  if (row.origin !== "exchange") return row;
  const key = await exchangeDraftKeyOf(row.id).catch(() => null);
  const own = key ? await getDraft(key).catch(() => null) : null;
  if (own) return localDraftRow(own);
  if (await isInMailbox(row)) return row;
  // The mailbox has it no more, and no link says whose copy it was. The one
  // draft here to the same people, with the same subject, is that draft. Two
  // are a guess, and a guess can send the wrong words.
  announceDraftCopies();
  const same = (await listMailDrafts()).map(localDraftRow).filter((d) => sameMessage(d, row));
  return same.length === 1 ? same[0] : null;
}
