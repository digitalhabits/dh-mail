/**
 * The server copy of an Exchange (EWS) draft (phase 5, section 14.1 of
 * `docs/mail-exchange-ews.md`).
 *
 * A draft is kept in this app (`local-drafts.ts`). For an Exchange mailbox
 * the server also keeps a copy, in Drafts, so the draft is in Outlook on the
 * web too. A new version replaces the one before: the new one is saved, and
 * then the old one is deleted (soft, not for good). The link from a draft
 * here to its copy on the server is kept in the store's settings, so that
 * only an item this app saved is ever deleted as a version.
 *
 * The ids of the versions before are kept too, for a while. Each save gives
 * the copy a new id, and the old id stands in the Drafts list on the screen,
 * and in the local copy of the mailbox, until each is read again. With no
 * record of it, the old version showed as a draft made elsewhere, and opened
 * as an empty thread. An old version that the server did not delete is asked
 * for again at the next save.
 *
 * The MIME is built by the caller (`apps/mail/src/exchange-draft-copy.ts`):
 * this module holds no send code, so the Drafts list can use it.
 */

import { utf8ToBase64 } from "@/lib/base64";
import { invoke } from "@/lib/mail/exchange-native";
import { dropScheduleOfDraft } from "@/lib/mail/scheduled-drafts";
import { wakeExchangeSync } from "@/lib/mail/exchange-sync";
import { mailStore } from "@/lib/mail/store";

const COPIES_KEY = "dh-mail-exchange-draft-copies";

/** One draft's copy on the server. */
type Copy = { account: string; itemId: string };

const OLD_COPIES_KEY = "dh-mail-exchange-draft-old-copies";
/** How many old versions are remembered: some for each of many drafts. */
const OLD_COPIES_KEPT = 600;
/** How many are asked for again in one go. The rest wait for the next save. */
const RETRIES_AT_ONCE = 5;

/** A version that was replaced, or whose draft went. `left`: it can still be on the server. */
type OldCopy = Copy & { key: string; left?: boolean };

/** Said on the window when the server copies changed: a Drafts list on show reads again. */
export const EXCHANGE_DRAFT_COPIES_EVENT = "dh-mail-exchange-draft-copies";

export function announceDraftCopies(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(EXCHANGE_DRAFT_COPIES_EVENT));
}

async function readOldCopies(): Promise<OldCopy[]> {
  try {
    const raw = await mailStore().settings.get(OLD_COPIES_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? (list as OldCopy[]) : [];
  } catch {
    return [];
  }
}

/** The newest last. One that can still be on the server is never the one forgotten. */
async function writeOldCopies(old: OldCopy[]): Promise<void> {
  const over = old.length - OLD_COPIES_KEPT;
  let dropped = 0;
  const kept = over > 0 ? old.filter((c) => c.left || dropped++ >= over) : old;
  await mailStore().settings.set(OLD_COPIES_KEY, JSON.stringify(kept));
}

/** Out of the local copy of the mailbox, and out of its drafts. */
async function leaveLocalCopy(copy: Copy): Promise<void> {
  await mailStore().messages.removeMessages(copy.account, [copy.itemId]).catch(() => undefined);
}

/** Note an old version, and ask again for those the server kept. In turn only. */
async function retire(gone: OldCopy | null): Promise<void> {
  const old = await readOldCopies();
  const waiting = old.filter((c) => c.left).slice(0, RETRIES_AT_ONCE);
  if (!gone && !waiting.length) return;
  for (const copy of waiting) {
    try {
      await deleteOnServer(copy, false);
      copy.left = false;
      await leaveLocalCopy(copy);
    } catch (err) {
      // Busy still: the next save asks again.
      console.warn("[mail] an old version of a draft is still on the server:", err);
      break;
    }
  }
  await writeOldCopies(gone ? [...old.filter((c) => c.itemId !== gone.itemId), gone] : old);
}

async function readCopies(): Promise<Record<string, Copy>> {
  const raw = await mailStore().settings.get(COPIES_KEY).catch(() => null);
  try {
    return raw ? (JSON.parse(raw) as Record<string, Copy>) : {};
  } catch {
    return {};
  }
}

async function writeCopies(copies: Record<string, Copy>): Promise<void> {
  await mailStore().settings.set(COPIES_KEY, JSON.stringify(copies));
}

/** One write at a time for the whole map: two drafts must not lose a link. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

async function deleteOnServer(copy: Copy, discard: boolean): Promise<void> {
  await invoke("mail_ews_delete_draft", { account: copy.account, itemId: copy.itemId, discard });
}

/**
 * Save a new version of a draft's copy (`mime`: the whole message, as
 * text). The version before goes after the new one is saved, soft.
 */
export function saveExchangeDraftCopy(key: string, account: string, mime: string, bcc: string[]): Promise<void> {
  const email = account.trim().toLowerCase();
  return inTurn(async () => {
    const copies = await readCopies();
    const before = copies[key];
    const replaces = before?.account === email ? before.itemId : null;
    const saved = await invoke<{ itemId: string; oldLeft?: boolean }>("mail_ews_save_draft", {
      account: email,
      mime: utf8ToBase64(mime),
      bcc,
      replaces,
    });
    // The draft moved to another Exchange mailbox: its old copy goes too.
    let left = saved.oldLeft === true;
    if (before && before.account !== email) {
      left = await deleteOnServer(before, false).then(
        () => false,
        () => true
      );
    }
    copies[key] = { account: email, itemId: saved.itemId };
    await writeCopies(copies);
    const replaced = before && before.itemId !== saved.itemId ? before : null;
    await retire(replaced ? { ...replaced, key, left } : null);
    if (replaced) await leaveLocalCopy(replaced);
    announceDraftCopies();
  });
}

/** The draft here was sent or discarded: its copy goes too, soft. */
export function deleteExchangeDraftCopy(key: string): Promise<void> {
  return inTurn(async () => {
    const copies = await readCopies();
    const copy = copies[key];
    if (!copy) return;
    const failed = await deleteOnServer(copy, false).then(
      () => null,
      (err: unknown) => ({ err })
    );
    delete copies[key];
    await writeCopies(copies);
    await retire({ ...copy, key, left: Boolean(failed) });
    // Out of the copy at once, as a discard does: the thread stopped showing
    // "Draft" only when the next sync came round.
    await leaveLocalCopy(copy);
    announceDraftCopies();
    if (failed) throw failed.err;
    wakeExchangeSync(copy.account, "all");
  });
}

/** The server ids of this app's own draft copies, and of the versions before them. */
export async function exchangeDraftCopyIds(): Promise<Set<string>> {
  const [now, old] = await Promise.all([readCopies(), readOldCopies()]);
  return new Set([...Object.values(now), ...old].map((c) => c.itemId));
}

/** The draft here that a server id is, or was, the copy of. */
export async function exchangeDraftKeyOf(itemId: string): Promise<string | null> {
  const copies = await readCopies();
  const key = Object.keys(copies).find((k) => copies[k].itemId === itemId);
  return key ?? (await readOldCopies()).find((c) => c.itemId === itemId)?.key ?? null;
}

/**
 * Discard a draft that is on the server, from the Drafts view, or after
 * the message was sent from it. A copy of this app's own draft goes soft,
 * and its link goes. Any other draft goes to Deleted Items when the reader
 * discards it, as the Outlook provider moves a discarded draft; after a
 * send it goes soft, as Outlook deletes the draft of a sent message.
 */
export function discardExchangeDraft(account: string, itemId: string, afterSend = false): Promise<void> {
  const email = account.trim().toLowerCase();
  return inTurn(async () => {
    // A scheduled draft sent by hand or discarded must not go at its time
    // as well. First, so a delete that fails cannot leave it scheduled.
    await dropScheduleOfDraft(email, itemId);
    const copies = await readCopies();
    const ownKey = Object.keys(copies).find((k) => copies[k].itemId === itemId);
    const wasOwn = ownKey ?? (await readOldCopies()).find((c) => c.itemId === itemId)?.key;
    await deleteOnServer({ account: email, itemId }, !wasOwn && !afterSend);
    if (ownKey) {
      delete copies[ownKey];
      await writeCopies(copies);
    }
    if (wasOwn) await retire({ account: email, itemId, key: wasOwn });
    await mailStore().messages.removeMessages(email, [itemId]).catch(() => undefined);
    wakeExchangeSync(email, "all");
  });
}

/**
 * After a send in a thread: this app's own server copies of drafts still in
 * it go, as the sent draft's would. Its copy is found by the key of the draft
 * here. That is not enough alone: if the key does not match (the draft
 * resumed under another), the copy stays, and the thread goes on showing
 * "Draft" with the sent words in the composer. Only copies this app saved are touched.
 */
export async function discardOwnDraftCopiesInThread(account: string, threadId: string, except?: string): Promise<void> {
  const email = account.trim().toLowerCase();
  const own = await exchangeDraftCopyIds();
  if (!own.size) return;
  const rows = await mailStore().messages.thread(email, threadId).catch(() => []);
  for (const row of rows) {
    if (!row.isDraft || row.messageId === except || !own.has(row.messageId)) continue;
    await discardExchangeDraft(email, row.messageId, true);
  }
}
