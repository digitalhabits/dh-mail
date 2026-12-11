/**
 * The runner for the action queue of the providers whose worker is in the
 * interface (Outlook, Exchange). The Gmail worker runs its own, in Rust.
 *
 * Each provider gives how to carry one action to its server (`deliver`) and
 * what an error says (`classify`). The rest is the same for both, and is
 * here:
 *
 * - One flush at a time for each mailbox; a second waits for the first.
 * - In order. An action that cannot get through for a reason that says
 *   nothing about it (no network) keeps its place, and the flush stops. A
 *   refusal is counted; until it is given up, the thread's later actions
 *   wait too, so they never reach the server before it.
 * - Refused for good, or gone: the rows go back as the action's `before`
 *   says, and the reader is told (`mail-sync-action-failed`).
 * - An action that the server cannot do, while the server answers (`busy`,
 *   or `transient` after the worker said the server answered): the flush
 *   goes on with the other threads, the action is tried again less and
 *   less often, and after about an hour it is given up as a refusal is.
 *   Before, such an action kept its place for ever, was tried every 10
 *   seconds, and nothing queued after it went out (2026-12-11: a "not
 *   junk" that Graph could not do held eight actions for a day).
 * - A refused password (`stop`) stops the mailbox's queue until `resume`.
 * - A move that changed item ids is done, and those ids written into the
 *   later actions, in one store step (`actions.doneRenaming`).
 * - Undo of an action that has not gone out takes it back
 *   (`cancelInverse`): neither goes to the server.
 */

import { invalidateInboxCache } from "@/lib/mail/inbox-cache";
import { notifySyncChanged, reportActionRefused } from "@/lib/mail/local-store";
import { mailStore } from "@/lib/mail/store";
import type { MailPendingAction } from "@/lib/mail/store/types";

/**
 * What an error says. `transient`: nothing about the action; it waits and
 * the try is not counted. `busy`: the server answered, and could not do it
 * now (a server fault, a mailbox told to wait). `gone`: what it was about
 * is no longer there. `refused`: the server's word on the action, counted.
 * `stop`: the sign-in was refused; the queue stops until the reader
 * connects again.
 */
export type QueueFailure = "transient" | "busy" | "gone" | "refused" | "stop";

/**
 * How long an action waits for a server that answers and cannot do it:
 * this many tries, over at least this long. Then it is given up.
 */
export const STUCK_TRIES = 12;
export const STUCK_MS = 60 * 60_000;
/** The wait before the next try of such an action: 10 seconds, doubled each time, to 5 minutes. */
const STUCK_FIRST_WAIT_MS = 10_000;
const STUCK_MAX_WAIT_MS = 5 * 60_000;
export function stuckWaitMs(tries: number): number {
  return Math.min(STUCK_FIRST_WAIT_MS * 2 ** Math.max(0, tries - 1), STUCK_MAX_WAIT_MS);
}

/** The clock, so a test can move it. */
export const queueClock = { now: () => Date.now() };

export type QueueDelivery = {
  /** Items to put back as they were, and why: `all`, or some by id. */
  putBack?: { ids: string[] | "all"; error: string } | null;
  /** Old item id to new, from a move. */
  newIds?: Record<string, string>;
};

export type QueueProvider = {
  /** For the log. */
  name: string;
  /** The kinds this provider queues. Any other is dropped. */
  kinds: ReadonlySet<string>;
  /** The action on the server. Throws when the whole request failed. */
  deliver(email: string, action: MailPendingAction): Promise<QueueDelivery>;
  classify(err: unknown): QueueFailure;
};

export type ActionQueue = {
  /** Carry the mailbox's queue to the server. Throws only after `stop`. */
  flush(account: string): Promise<void>;
  /**
   * When `kind` undoes the thread's newest queued action, and that one has
   * not gone out, take it back. True: taken back; queue nothing.
   */
  cancelInverse(account: string, threadId: string, kind: string, payload?: Record<string, unknown>): Promise<boolean>;
  /** Go on after a `stop`: a new connect. */
  resume(account: string): void;
  /**
   * The worker read the mailbox from the server just now. A `transient`
   * failure after this is not the network's: it counts as `busy` does.
   */
  answered(account: string): void;
};

/** Each action and the one that takes it back. */
const INVERSE: Record<string, string> = {
  archive: "unarchive",
  unarchive: "archive",
  trash: "untrash",
  untrash: "trash",
  junk: "notjunk",
  notjunk: "junk",
  read: "unread",
  unread: "read",
  star: "unstar",
  unstar: "star",
  move: "unmove",
  unmove: "move",
};

const key = (account: string) => account.trim().toLowerCase();

/** The item ids a payload names, renamed. Its `before` follows. */
function renamed(payload: Record<string, unknown>, newIds: Record<string, string>): Record<string, unknown> {
  const out = { ...payload };
  if (Array.isArray(payload.ids)) out.ids = payload.ids.map((id) => newIds[String(id)] ?? id);
  if (payload.before && typeof payload.before === "object") {
    out.before = Object.fromEntries(Object.entries(payload.before).map(([id, was]) => [newIds[id] ?? id, was]));
  }
  return out;
}

export function createActionQueue(provider: QueueProvider): ActionQueue {
  const chains = new Map<string, Promise<void>>();
  const paused = new Set<string>();
  /** The action each mailbox's flush has on the server now. */
  const inFlight = new Map<string, number>();
  /** Taken back while a flush that had already read the queue was running. */
  const cancelled = new Set<number>();
  /** When each mailbox's server last answered its worker. */
  const answeredAt = new Map<string, number>();
  /**
   * The actions that wait: when each last failed, and the tries (and the
   * first of them) that failed while the server answered. Kept for this
   * run of the app only: a new start gives an action a new hour.
   */
  const waiting = new Map<number, { lastAt: number; tries: number; since: number }>();

  /**
   * A try that says nothing about the action failed. `stop` when the
   * server may not be there: the queue keeps its order. When the server
   * answers, the thread's later actions wait, the others go on, and the
   * action is given up after STUCK_TRIES over STUCK_MS.
   */
  async function waits(email: string, action: MailPendingAction, message: string, busy: boolean, held: Set<string>): Promise<"stop" | "next"> {
    const now = queueClock.now();
    const was = waiting.get(action.id);
    const there = busy || (was != null && (answeredAt.get(email) ?? 0) > was.lastAt);
    if (!there) {
      waiting.set(action.id, { lastAt: now, tries: was?.tries ?? 0, since: was?.since ?? now });
      return "stop";
    }
    const tries = (was?.tries ?? 0) + 1;
    const since = was?.tries ? was.since : now;
    if (tries >= STUCK_TRIES && now - since >= STUCK_MS) {
      waiting.delete(action.id);
      await mailStore().actions.done(action.id);
      await putBack(email, action, "all", message);
      return "next";
    }
    waiting.set(action.id, { lastAt: now, tries, since });
    held.add(action.threadId);
    return "next";
  }

  async function putBack(email: string, action: MailPendingAction, ids: string[] | "all", error: string): Promise<void> {
    const before = (action.payload.before ?? {}) as Record<string, unknown>;
    const back = ids === "all" ? before : Object.fromEntries(ids.filter((id) => id in before).map((id) => [id, before[id]]));
    console.warn(`[mail-sync] ${email}: ${action.kind} on ${action.threadId} refused for good: ${error}`);
    if (Object.keys(back).length) await mailStore().actions.restore(email, back);
    invalidateInboxCache();
    notifySyncChanged(email);
    reportActionRefused({ account: email, threadId: action.threadId, kind: action.kind, error });
  }

  /**
   * What a failed delivery does to the queue. `stop`: end this flush and
   * keep the order. `next`: go on to the next action.
   */
  async function failed(email: string, action: MailPendingAction, err: unknown, held: Set<string>): Promise<"stop" | "next"> {
    const store = mailStore();
    const message = err instanceof Error ? err.message : String(err);
    switch (provider.classify(err)) {
      case "stop":
        paused.add(email);
        await store.actions.failed(action.id, message, true);
        throw err;
      case "transient":
      case "busy":
        await store.actions.failed(action.id, message, true);
        return waits(email, action, message, provider.classify(err) === "busy", held);
      case "gone":
        waiting.delete(action.id);
        await store.actions.done(action.id);
        await putBack(email, action, "all", message);
        return "next";
      case "refused": {
        const { givenUp } = await store.actions.failed(action.id, message, false);
        if (givenUp) {
          waiting.delete(action.id);
          await putBack(email, action, "all", message);
        } else held.add(action.threadId);
        return "next";
      }
    }
  }

  /** One action on the server, marked in flight while it is. Null: it failed. */
  async function attempt(email: string, action: MailPendingAction, held: Set<string>): Promise<QueueDelivery | "stop" | null> {
    inFlight.set(email, action.id);
    try {
      return await provider.deliver(email, action);
    } catch (err) {
      return (await failed(email, action, err, held)) === "stop" ? "stop" : null;
    } finally {
      inFlight.delete(email);
    }
  }

  async function flushNow(email: string): Promise<void> {
    if (paused.has(email)) return;
    const store = mailStore();
    const pending = await store.actions.pending(email);
    /** Threads with an earlier action still waiting: their later ones wait too. */
    const held = new Set<string>();
    let delivered = false;
    try {
      for (const [at, action] of pending.entries()) {
        if (cancelled.delete(action.id)) continue;
        if (!provider.kinds.has(action.kind)) {
          await store.actions.done(action.id);
          continue;
        }
        if (held.has(action.threadId)) continue;
        // Failed while the server answered: not again before its wait is over.
        const wait = waiting.get(action.id);
        if (wait?.tries && queueClock.now() < wait.lastAt + stuckWaitMs(wait.tries)) {
          held.add(action.threadId);
          continue;
        }
        const result = await attempt(email, action, held);
        if (result === "stop") return;
        if (!result) continue;
        waiting.delete(action.id);
        delivered = true;
        const newIds = result.newIds ?? {};
        if (Object.keys(newIds).length) {
          await store.actions.doneRenaming(action.id, newIds);
          for (const later of pending.slice(at + 1)) later.payload = renamed(later.payload, newIds);
        } else {
          await store.actions.done(action.id);
        }
        if (result.putBack) await putBack(email, action, result.putBack.ids, result.putBack.error);
      }
    } finally {
      if (delivered) {
        invalidateInboxCache();
        notifySyncChanged(email);
      }
    }
  }

  return {
    flush(account) {
      const email = key(account);
      const next = (chains.get(email) ?? Promise.resolve()).then(() => flushNow(email));
      const settled = next.catch(() => undefined);
      chains.set(email, settled);
      void settled.then(() => {
        if (chains.get(email) === settled) chains.delete(email);
      });
      return next;
    },

    async cancelInverse(account, threadId, kind, payload = {}) {
      const email = key(account);
      const store = mailStore();
      const last = (await store.actions.pending(email)).filter((a) => a.threadId === threadId).at(-1);
      if (!last || INVERSE[last.kind] !== kind) return false;
      if ((kind === "move" || kind === "unmove") && String(last.payload.label ?? "") !== String(payload.label ?? "")) return false;
      // On the server right now: too late to take back; the undo is queued.
      // No await between this test and the mark, so a flush cannot start it
      // in between; one that read the queue before skips it by the mark.
      if (inFlight.get(email) === last.id) return false;
      cancelled.add(last.id);
      if (!(await store.actions.cancel(last.id))) {
        cancelled.delete(last.id);
        return false;
      }
      waiting.delete(last.id);
      invalidateInboxCache();
      notifySyncChanged(email);
      return true;
    },

    resume(account) {
      paused.delete(key(account));
    },

    answered(account) {
      answeredAt.set(key(account), queueClock.now());
    },
  };
}
