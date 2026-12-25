/**
 * Outlook (Graph) actions that wait for the server: read, unread, archive,
 * trash, junk, and a move, with their undos.
 *
 * The reader's action changes the copy and goes into the queue in one step
 * (the store's `actions.enqueue`, which also keeps how each message of the
 * thread was). This module carries the queue to Graph, in order: at once
 * after the action, and at the start of each pass of the worker
 * (`outlook-sync.ts`), which ends by putting what is still queued back on
 * the copy (`actions.replay`). With no network the action stays in the
 * queue and in the copy until Graph can be reached.
 *
 * A moved message gets a new id from Graph; `moveOutlookMessage` notes it
 * (`noteOutlookMove`), so the copy does not lose the row between folders.
 * The order, the retries and the undo are the shared runner's
 * (`action-queue.ts`); a queued action names a conversation, not items.
 * Delete forever is not queued: it cannot be undone, and goes to Graph first.
 */

import "server-only";

import { createActionQueue, type QueueDelivery, type QueueFailure } from "@/lib/mail/action-queue";
import { heldBackIds } from "@/lib/mail/held-back";
import { invalidateInboxCache } from "@/lib/mail/inbox-cache";
import { localStoreServes, notifySyncChanged } from "@/lib/mail/local-store";
import { outlookAccessTokenFor } from "@/lib/mail/outlook-token";
import { mailStore } from "@/lib/mail/store";
import type { MailPendingAction } from "@/lib/mail/store/types";
import { listConversationMessages, markOutlookMessageRead } from "@/lib/outlook/api";
import { moveOutlookThread, type OutlookMoveKind } from "@/lib/mail/outlook-thread-move";

export type OutlookQueuedKind =
  | "read"
  | "unread"
  | "archive"
  | "unarchive"
  | "trash"
  | "untrash"
  | "junk"
  | "notjunk"
  | "move"
  | "unmove";

const KINDS = new Set<string>(["read", "unread", "archive", "unarchive", "trash", "untrash", "junk", "notjunk", "move", "unmove"]);

/**
 * The reader's action, when the copy serves the mailbox: into the copy and
 * the queue, then one try to deliver it. An undo of an action still queued
 * takes that one back instead. False: the copy does not serve it yet, and
 * the caller goes to Graph as before. Never throws for the network.
 *
 * `payload.label` is what the copy calls the folder of a move (its path);
 * `payload.folderId` is Graph's id for it.
 */
export async function queueOutlookAction(
  account: string,
  threadId: string,
  kind: OutlookQueuedKind,
  payload: Record<string, unknown> = {}
): Promise<boolean> {
  const email = account.trim().toLowerCase();
  if (!(await localStoreServes(email))) return false;
  if (await queue.cancelInverse(email, threadId, kind, payload)) return true;
  // `folders`: a message is in one folder, so the copy leaves the sent
  // replies where they are, as `moveOutlookThread` does on Graph.
  const except = await heldBackIds(email, threadId, kind);
  await mailStore().actions.enqueue({
    account: email,
    threadId,
    kind,
    payload: { ...payload, folders: true, ...(except.length ? { except } : null) },
    apply: true,
  });
  invalidateInboxCache();
  notifySyncChanged(email);
  await flushOutlookActions(email).catch((err: unknown) => {
    console.warn(`[mail-sync] ${email}: the action stays queued: ${err instanceof Error ? err.message : String(err)}`);
  });
  return true;
}

/**
 * What a failure says. `transient`: nothing about the action — no network,
 * a sign-in to renew. The queue waits and keeps its order, and the try is
 * not counted. `busy`: Graph answered that it cannot now — a server fault,
 * a mailbox told to wait. The other threads go on, and an action that
 * Graph can never do is given up after an hour (action-queue.ts).
 * `gone`: the mail is no longer there. `refused`: Graph's word on the
 * action, counted toward the tries.
 */
export function outlookFailure(err: unknown): QueueFailure {
  const message = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number } | null)?.status;
  if (/invalid_grant|reconnect|AADSTS/i.test(message)) return "transient";
  if (status == null) return "transient";
  if (status === 401) return "transient";
  if (status === 408 || status === 429 || status >= 500) return "busy";
  if (status === 404) return "gone";
  return "refused";
}

/** The action on Graph. Nothing found: the conversation is gone. */
async function deliver(email: string, action: MailPendingAction): Promise<QueueDelivery> {
  const token = await outlookAccessTokenFor(email);
  let found: boolean;
  if (action.kind === "read") {
    const page = await listConversationMessages(token, action.threadId, { top: 100 });
    // One PATCH for each message that is unread, and none for the rest.
    await Promise.all(page.messages.filter((m) => m.isRead === false).map((m) => markOutlookMessageRead(token, m.id, true)));
    found = page.messages.length > 0;
  } else if (action.kind === "unread") {
    const page = await listConversationMessages(token, action.threadId, { top: 1 });
    const newest = page.messages[page.messages.length - 1];
    if (newest) await markOutlookMessageRead(token, newest.id, false);
    found = Boolean(newest);
  } else {
    const { folderId, except } = action.payload;
    const keep = Array.isArray(except) ? except.map(String) : [];
    found =
      (await moveOutlookThread(email, token, action.threadId, action.kind as OutlookMoveKind, typeof folderId === "string" && folderId ? folderId : undefined, keep)) > 0;
  }
  return found ? {} : { putBack: { ids: "all", error: "The conversation is no longer in the mailbox." } };
}

const queue = createActionQueue({ name: "outlook", kinds: KINDS, deliver, classify: outlookFailure });

/** A pass of the worker read the mailbox from Graph: Graph answers. */
export function noteOutlookAnswered(account: string): void {
  queue.answered(account);
}

/** Carry the mailbox's queue to Graph, in order. */
export function flushOutlookActions(account: string): Promise<void> {
  return queue.flush(account);
}

/**
 * Put the queue back on top of the copy, after a pass wrote Graph's view.
 *
 * `wrote`: the pass wrote rows. A pass that wrote nothing left the copy as
 * the queue had made it, and the list is not told. The worker runs every
 * 10 seconds. With one action that could not go out, each pass told the
 * list, and the list was read again twice every 10 seconds for as long as
 * the action waited (Ulrik, 2026-12-11: the rows flickered).
 */
export async function replayOutlookActions(account: string, wrote = true): Promise<void> {
  const email = account.trim().toLowerCase();
  if ((await mailStore().actions.replay(email)) > 0 && wrote) {
    invalidateInboxCache();
    notifySyncChanged(email);
  }
}
