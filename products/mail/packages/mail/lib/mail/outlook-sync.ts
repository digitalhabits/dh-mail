/**
 * The local copy of an Outlook mailbox, kept by Graph delta queries.
 *
 * Graph has no request budget, so this worker is here for the same reason
 * Apple Mail keeps a copy: the list, search, and opening a message read
 * disk, and work offline. One pass reads every folder's delta — the whole
 * folder the first time, the changes since the last link after that — and
 * writes rows, labels, and bodies into the same tables the Gmail worker
 * fills. It runs in the interface's process on a timer, and is woken after
 * anything the reader did. See docs/mail-local-store.md, sections 5.5 and
 * 6.
 *
 * Each pass starts by carrying the reader's queued actions to Graph, and
 * ends by putting what is still queued back on the copy (`outlook-queue.ts`):
 * a pass writes Graph's view, and Graph has not heard of those yet.
 */

import { OUTLOOK_REREAD_KEY as REPAIR_KEY } from "@/lib/mail/storage-keys";
import { removalsToApplyNow, settledOutlookMoves } from "@/lib/mail/outlook-moves";
import { flushOutlookActions, noteOutlookAnswered, replayOutlookActions } from "@/lib/mail/outlook-queue";
import "server-only";

import {
  getOutlookMessageForSync,
  graphAddress,
  graphAddresses,
  isPartialDeltaEntry,
  listOutlookFolderDelta,
  type GraphMessage,
} from "@/lib/outlook/api";
import {
  listOutlookAttachmentMeta,
  outlookPicturesAndFiles,
  bodyHasInlineImage,
} from "@/lib/outlook/attachments";
import { clearOutlookAccessToken, outlookAccessTokenFor } from "@/lib/mail/outlook-token";
import { backgroundToken } from "@/lib/outlook/graph";
import { listOutlookFolders, type OutlookFolder } from "@/lib/mail/outlook-folders";
import { mailStore } from "@/lib/mail/store";
import type { MailStoredMessage, MailSyncState } from "@/lib/mail/store/types";
import { notifySyncChanged, notifySyncState } from "@/lib/mail/local-store";
import { invalidateInboxCache } from "@/lib/mail/inbox-cache";
import {
  flushOutlookOutbox,
  registerOnlineOutboxWake,
  registerOutlookOutboxWake,
} from "@/lib/mail/provider-outbox";

/*
  How often the server is asked.

  Graph has no way to tell a desktop app that mail arrived: its change
  notifications go to a public web address, which a laptop does not have.
  So the worker asks — the inbox every few seconds, since that is where
  new mail lands and where a minute's lag is felt, and every folder once
  a minute for what was moved, filed, or sent. A delta call on a folder
  with nothing new is one small request, well inside what Graph allows.
*/
const INBOX_EVERY_MS = 10_000;
const ALL_EVERY_MS = 60_000;
const SENT_RETRY_DELAYS_MS = [1_500, 4_000, 10_000];
const BACKOFF_MS = [10_000, 30_000, 60_000, 300_000];

type Worker = {
  timer: number | null;
  running: boolean;
  /** The pass under way, for a stop to wait on. */
  current: Promise<void> | null;
  stop: boolean;
  failures: number;
  /** A refused token was dropped and the pass tried again fresh, since the last pass that went through. */
  triedFresh?: boolean;
  /** When every folder was last walked; 0 asks for all of them next. */
  lastAll: number;
  /** Sync Sent Items right away on the next pass (after a send succeeds). */
  sentSoon: boolean;
  /** Remaining follow-up delays (ms) while waiting for a just-sent item in Sent Items. */
  sentFollowUps: number[];
  /** Woken during a pass: run again soon after this pass ends. */
  again: boolean;
  /** The folder list from the last full walk, for the inbox-only passes. */
  folders: OutlookFolder[] | null;
  /**
   * The first walk of every folder has been completed since this worker
   * started. Until then a full pass is the first read, and says so with a
   * count — however many times an error or a stop cut the one before short.
   */
  firstReadDone: boolean;
  unlistenOnline: () => void;
};
const workers = new Map<string, Worker>();
/**
 * The mailboxes whose pass under way has written rows to the copy. The
 * queue is put back on the copy after every pass, and the list is told
 * only for a pass that is in here (`replayOutlookActions`).
 */
const wroteRows = new Set<string>();

registerOutlookOutboxWake((email) => wakeOutlookSync(email, "sent", { followUpSent: true }));

export function startOutlookSync(account: string): boolean {
  const email = account.trim().toLowerCase();
  if (workers.has(email)) return false;
  const unlistenOnline = registerOnlineOutboxWake(`outlook:${email}`, () => {
    void flushOutlookOutbox(email);
    wakeOutlookSync(email, "sent", { followUpSent: true });
  });
  const worker: Worker = {
    timer: null,
    running: false,
    current: null,
    stop: false,
    failures: 0,
    lastAll: 0,
    sentSoon: false,
    sentFollowUps: [],
    again: false,
    folders: null,
    firstReadDone: false,
    unlistenOnline,
  };
  workers.set(email, worker);
  void runSoon(email, 0);
  return true;
}

/**
 * Stop, and wait for a pass under way to end. The caller is about to
 * drop the mailbox's rows; a pass still running would write them back,
 * with a delta link that makes the next connect think it had synced.
 */
export async function stopOutlookSync(account: string): Promise<void> {
  const email = account.trim().toLowerCase();
  const worker = workers.get(email);
  if (!worker) return;
  worker.stop = true;
  worker.unlistenOnline();
  if (worker.timer != null) window.clearTimeout(worker.timer);
  workers.delete(email);
  await worker.current?.catch(() => undefined);
  // The row as it stands, with the phase changed: a state that named only the
  // phase wiped the count of a first read, and the list took the read for done.
  await publish({ ...(await overallRow(email)), account: email, folder: "", phase: "none" });
}

/** The mailbox's own row, as the store holds it now. */
async function overallRow(email: string): Promise<MailSyncState | undefined> {
  const states = await mailStore().sync.list().catch(() => [] as MailSyncState[]);
  return (Array.isArray(states) ? states : []).find((s) => s.account === email && s.folder === "");
}

/** Look at the server now rather than at the next tick. */
export function wakeOutlookSync(
  account: string,
  scope: "all" | "inbox" | "sent" = "all",
  options?: { followUpSent?: boolean }
): void {
  const email = account.trim().toLowerCase();
  const worker = workers.get(email);
  if (!worker) return;
  // Mail that moved went to a folder that is not the inbox, so the next
  // pass walks them all. Read or unread moved nothing: the inbox is enough.
  if (scope === "all") worker.lastAll = 0;
  if (scope === "sent") worker.sentSoon = true;
  if (options?.followUpSent) worker.sentFollowUps = [...SENT_RETRY_DELAYS_MS];
  void runSoon(email, 500);
}

export function outlookSyncRunning(): string[] {
  return [...workers.keys()].sort();
}

async function runSoon(email: string, delay: number): Promise<void> {
  const worker = workers.get(email);
  if (!worker || worker.stop) return;
  if (worker.timer != null) window.clearTimeout(worker.timer);
  worker.timer = window.setTimeout(() => {
    worker.timer = null;
    void pass(email);
  }, delay);
}

async function pass(email: string): Promise<void> {
  const worker = workers.get(email);
  if (!worker || worker.stop) return;
  if (worker.running) {
    worker.again = true;
    return;
  }
  worker.running = true;
  worker.again = false;
  wroteRows.delete(email);
  const all = Date.now() - worker.lastAll >= ALL_EVERY_MS || !worker.folders;
  const wantSent = worker.sentSoon;
  worker.sentSoon = false;
  const scope: "all" | "inbox" | "sent" = all ? "all" : wantSent ? "sent" : "inbox";
  let sentChanged = false;
  // Flush queued sends and actions first so the pass reads Graph as the
  // reader left it.
  const run = flushOutlookOutbox(email)
    .catch((err: unknown) => console.warn(`[mail-outbox] ${email}: Outlook outbox flush failed:`, err))
    .then(() => flushOutlookActions(email))
    .catch((err: unknown) => console.warn(`[mail-sync] ${email}: the queued actions did not go: ${err instanceof Error ? err.message : String(err)}`))
    .then(async () => {
      const outcome = await syncFolders(email, scope, worker);
      sentChanged = outcome.sentChanged;
    });
  worker.current = run;
  // Set when a refused token is dropped: the pass runs again once it is over.
  let againFresh = false;
  try {
    await run;
    noteOutlookAnswered(email);
    if (all) worker.lastAll = Date.now();
    worker.failures = 0;
    worker.triedFresh = false;
    if (all && worker.firstReadDone && repairDue(email, PARTIAL_ROWS_MARK)) {
      await repairPartialRows(email).catch((err: unknown) =>
        console.warn(`[mail-sync] ${email}: the mended rows could not all be read: ${err instanceof Error ? err.message : String(err)}`)
      );
    }
    if (worker.stop) return;
    if (sentChanged) worker.sentFollowUps = [];
    let nextDelay = worker.again ? 500 : INBOX_EVERY_MS;
    if (!worker.again && !sentChanged && worker.sentFollowUps.length > 0) {
      nextDelay = worker.sentFollowUps.shift()!;
      worker.sentSoon = true;
    }
    void runSoon(email, nextDelay);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[mail-sync] ${email}: ${reason}`);
    /*
      Graph refused the token: try once more with a fresh one before
      saying anything. A pass holds its token while it runs, and a Mac that
      slept in the middle of one woke to a token Graph had expired; the 401
      read as "needs reconnect" on a sign-in that was fine, and the notice
      went away by itself on the next pass (2026-10-24). A refused refresh
      (invalid_grant) is the real thing, and is said at once.
    */
    if (/\b401\b/.test(reason) && !/invalid_grant/i.test(reason) && !worker.triedFresh) {
      worker.triedFresh = true;
      clearOutlookAccessToken(email);
      againFresh = true;
      return;
    }
    /*
      The row as it stands, with the phase and the reason changed. The store
      writes every column of a state it is given, so a state that named only
      the phase wiped the count of the first read: the read that resumed
      started its bar again from nought, over mail it already had.
    */
    const prior = await overallRow(email);
    await publish({
      ...prior,
      account: email,
      folder: "",
      phase: "paused",
      lastError: /invalid_grant|reconnect|401/i.test(reason) ? `needs reconnect: ${reason}` : reason,
    });
    const wait = BACKOFF_MS[Math.min(worker.failures, BACKOFF_MS.length - 1)];
    worker.failures += 1;
    void runSoon(email, wait);
  } finally {
    // Also after a pass cut short: the pages it wrote are Graph's view.
    await replayOutlookActions(email, wroteRows.has(email)).catch((err: unknown) =>
      console.warn(`[mail-sync] ${email}: the queued actions could not be put back on the copy:`, err)
    );
    worker.running = false;
    worker.current = null;
    if (againFresh && !worker.stop) void runSoon(email, 0);
  }
}

/**
 * A repair that runs once for each mailbox: Deleted Items and Junk Email are
 * read again from the start.
 *
 * An earlier rule let a "left the inbox" report delete the row whatever folder
 * the copy had it in. So a mail that the reader sent to Trash can be missing
 * from the copy: it is on the server, in Deleted Items, and in no row here.
 * `removeMessages` with `leftFolder` prevents this now. The mail that is
 * missing comes back only when its folder is read again. These two folders are small, and are
 * where mail goes by the reader's own hand. The mark is kept in the page's
 * storage, for each mailbox and folder, so it runs once and not at each start.
 */
function repairMarks(): Record<string, true> {
  try {
    return JSON.parse(window.localStorage?.getItem(REPAIR_KEY) ?? "{}") as Record<string, true>;
  } catch {
    return {};
  }
}

function repairDue(email: string, folderId: string): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  return repairMarks()[`${email}|${folderId}`] !== true;
}

function repairDone(email: string, folderId: string): void {
  try {
    const marks = repairMarks();
    marks[`${email}|${folderId}`] = true;
    window.localStorage?.setItem(REPAIR_KEY, JSON.stringify(marks));
  } catch {
    // No storage: the repair runs again next time, which costs a read.
  }
}

/** Graph's folder roles as the store's labels. */
function labelFor(role: string | undefined, path: string): string | null {
  switch (role) {
    case "inbox":
      return "INBOX";
    case "sent":
      return "SENT";
    case "drafts":
      return "DRAFT";
    case "trash":
      return "TRASH";
    case "junk":
      return "SPAM";
    case "archive":
      return null;
    default:
      return path;
  }
}

/** One message's body as the copy keeps it. */
type PageBody = { id: string; text: string; html: string | null; inline: Record<string, string>; attachments: unknown[] };

/**
 * What a message carries. Null when Graph will not say.
 *
 * A failure was read as "no files", and that was kept for good: no later
 * pass asks again. With no answer at all (the network went) the page fails
 * and is read again. When Graph refuses this one message, its body is not
 * kept, and an open conversation asks Graph for it.
 */
async function filesOf(token: string, messageId: string) {
  try {
    return await listOutlookAttachmentMeta(token, messageId);
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    if (status == null) throw err;
    // Gone since the page was made: its removal is on the way.
    if (status === 404) return [];
    console.warn(`[mail-sync] the files of a message were not read (${status}); its body is left out`);
    return null;
  }
}

/**
 * A page of a folder's delta, read: the rows it brings, the ids it says
 * are gone, and each message's body with its files and inline pictures.
 */
async function readPageEntries(
  token: string,
  entries: Awaited<ReturnType<typeof listOutlookFolderDelta>>["entries"],
  label: string | null
): Promise<{ rows: MailStoredMessage[]; removed: string[]; bodies: PageBody[] }> {
  const rows: MailStoredMessage[] = [];
  const removed: string[] = [];
  const pending: Promise<PageBody | null>[] = [];
  for (const entry of await completeEntries(token, entries)) {
    if (entry.kind === "removed") {
      removed.push(entry.id);
      continue;
    }
    const m = entry.message;
    rows.push(rowFrom(m, label));
    const html = m.body?.contentType?.toLowerCase() === "html" ? (m.body.content ?? "") : null;
    const text = html ? "" : (m.body?.content ?? m.bodyPreview ?? "");
    /*
      The attachments of a page's messages are asked for side by side.
      If they are asked for one after another, a page of a hundred messages
      with thirty attachments is thirty requests in a row. Each waits on
      the one before, and that is most of the hours a big mailbox takes.
      The Graph client lets three requests for a mailbox run at
      once and queues the rest, so this cannot ask faster than it may.
    */
    pending.push(
      (async (): Promise<PageBody | null> => {
        let inline: Record<string, string> = {};
        let attachments: unknown[] = [];
        if (m.hasAttachments || bodyHasInlineImage(html ?? undefined)) {
          const meta = await filesOf(token, m.id);
          if (!meta) return null;
          const parts = await outlookPicturesAndFiles(token, m.id, html ?? undefined, meta);
          inline = parts.inlineImages;
          attachments = parts.files.map((a) => ({
            section: a.id,
            filename: a.name || "attachment",
            mimeType: a.contentType || "application/octet-stream",
            size: a.size ?? 0,
          }));
        }
        return { id: m.id, text, html, inline, attachments };
      })()
    );
  }
  const bodies = (await Promise.all(pending)).filter((b): b is PageBody => b != null);
  return { rows, removed, bodies };
}

/**
 * A page's entries with every partial one made whole: Graph reports some
 * changes with only the fields that changed (see isPartialDeltaEntry), and
 * a row built from those wiped the subject, the sender and the text. The
 * whole message is asked for instead; one that is gone is dropped.
 */
async function completeEntries(
  token: string,
  entries: Awaited<ReturnType<typeof listOutlookFolderDelta>>["entries"]
): Promise<Awaited<ReturnType<typeof listOutlookFolderDelta>>["entries"]> {
  if (!entries.some((e) => e.kind === "message" && isPartialDeltaEntry(e.message))) return entries;
  const out = await Promise.all(
    entries.map(async (entry) => {
      if (entry.kind !== "message" || !isPartialDeltaEntry(entry.message)) return entry;
      const whole = await getOutlookMessageForSync(token, entry.message.id);
      // Gone between the page and this: its own removal is on the way.
      return whole ? { kind: "message" as const, message: whole } : null;
    })
  );
  return out.filter((e): e is NonNullable<typeof e> => e != null);
}

/*
  Once for each mailbox: the rows that a partial entry wrote before
  completeEntries existed are read again whole. They have no subject and no sender, and the
  message's own id stands for the conversation, so the thread cannot be
  opened. Found by those three together; each is asked for by its id.
*/
const PARTIAL_ROWS_MARK = "partial-rows-1";
async function repairPartialRows(email: string): Promise<void> {
  const store = mailStore();
  const broken: { id: string; label: string | null }[] = [];
  let before: number | null = null;
  for (let page = 0; page < 400; page += 1) {
    const { threads, nextBefore } = await store.messages.list({ accounts: [email], view: "all", before, limit: 500 });
    for (const t of threads) {
      if (t.subject || t.latest.fromEmail || t.threadId !== t.latest.messageId) continue;
      const label = t.labels.find((l) => l !== "DRAFT" && l !== "STARRED" && l !== "UNREAD") ?? null;
      broken.push({ id: t.latest.messageId, label });
    }
    if (nextBefore == null || !threads.length) break;
    before = nextBefore;
  }
  if (broken.length) {
    const token = backgroundToken(await outlookAccessTokenFor(email));
    for (const { id, label } of broken) {
      const whole = await getOutlookMessageForSync(token, id);
      if (!whole) continue;
      const { rows, bodies } = await readPageEntries(token, [{ kind: "message", message: whole }], label);
      if (rows.length) await storePageRows(email, rows, bodies);
    }
    console.info(`[mail-sync] ${email}: ${broken.length} row(s) read again whole`);
    invalidateInboxCache();
    notifySyncChanged(email);
  }
  repairDone(email, PARTIAL_ROWS_MARK);
}

/** A page's rows and their bodies, written to the copy. */
async function storePageRows(email: string, rows: MailStoredMessage[], bodies: PageBody[]): Promise<void> {
  const store = mailStore();
  if (rows.length) wroteRows.add(email);
  await store.messages.upsertMany(email, rows);
  for (const b of bodies) {
    await store.messages.putBody(email, b.id, {
      text: b.text || null,
      html: b.html,
      inlineImages: b.inline,
      attachments: b.attachments,
    });
  }
}

/**
 * The rows a page makes stale, taken out of the copy: a moved message's
 * old row, and the messages the folder says it no longer holds. True when
 * any row went.
 */
async function dropReplacedAndRemoved(
  email: string,
  rows: MailStoredMessage[],
  removed: string[],
  label: string | null
): Promise<boolean> {
  const store = mailStore();
  let changed = false;
  // A message this app moved arrives here under its new id. The row it
  // had before the move, kept until now, goes in the same step, so the
  // list never shows the mail twice and never shows it in no folder.
  const replaced = settledOutlookMoves(rows.map((r) => r.messageId));
  if (replaced.length) {
    wroteRows.add(email);
    await store.messages.removeMessages(email, replaced);
    changed = true;
  }
  if (removed.length) {
    // Gone from this folder: moved elsewhere (the other folder's delta
    // brings it back under its new label) or deleted for good. A message
    // that this app moved keeps its row until then: outlook-moves.ts.
    const now = removalsToApplyNow(removed);
    if (now.length) {
      // Believed about this folder only. The report can come after the
      // folder the message went to has delivered it, and must not take
      // the row that stands there now.
      wroteRows.add(email);
      await store.messages.removeMessages(email, now, { leftFolder: label ?? "" });
      changed = true;
    }
  }
  return changed;
}

function selectFoldersForScope(known: OutlookFolder[], scope: "all" | "inbox" | "sent"): OutlookFolder[] {
  const rank = (role: string | undefined) =>
    scope === "sent"
      ? role === "sent" ? 0 : role === "inbox" ? 1 : 2
      : role === "inbox" ? 0 : role === "sent" ? 1 : 2;
  const ordered = [...known].sort((a, b) => rank(a.role) - rank(b.role));
  if (scope === "sent") return ordered.filter((f) => f.role === "sent" || f.role === "inbox");
  if (scope === "inbox") return ordered.filter((f) => f.role === "inbox");
  return ordered;
}

async function syncFolders(
  email: string,
  scope: "all" | "inbox" | "sent",
  worker: Worker
): Promise<{ sentChanged: boolean }> {
  const known = scope === "all" || !worker.folders ? await listOutlookFolders(email) : worker.folders;
  worker.folders = known;
  // The inbox and sent items first, whatever order Graph lists them in.
  const folders = selectFoldersForScope(known, scope);
  const store = mailStore();
  const states = await store.sync.list();
  const overall = states.find((s) => s.account === email && s.folder === "");
  /*
    The first read is the first pass over every folder that gets to the
    end. The row's phase cannot tell this, for two reasons. An error
    partway puts the row at "paused", which reads as "not a first time".
    Then the walk that resumes says nothing while it reads the other forty
    thousand. Also, an inbox-only pass in the middle is the first pass to
    finish, and it ends the read with a count of the inbox alone.
    A pause after a completed read still announces nothing: the delta
    links stand, and only what changed is read.
  */
  /*
    A worker that starts on a mailbox it read to the end in an earlier sitting
    has no first read to do. Every folder holds a delta link, so the pass reads
    only what changed. Without this, each start of the app put up a bar at
    "0 of fifty thousand" that went away seconds later, which reads as a read
    that gave up.
  */
  const folderRow = (id: string) => states.find((s) => s.account === email && s.folder === id);
  if (scope === "all" && !worker.firstReadDone && folders.length && folders.every((f) => folderRow(f.id)?.phase === "live")) {
    worker.firstReadDone = true;
  }
  const firstTime = scope === "all" && !worker.firstReadDone;
  let total = 0;
  let done = 0;
  if (firstTime) {
    total = folders.reduce((n, f) => n + (f.count || 0), 0);
    // Taken up where the cut-short read left off, not from nought. A row whose
    // count an older version wiped starts from the folders that are finished.
    const kept = overall && overall.phase !== "live" ? (overall.fullSyncDone ?? 0) : 0;
    const finished = folders.reduce((n, f) => n + (folderRow(f.id)?.phase === "live" ? f.count || 0 : 0), 0);
    done = Math.max(kept, finished);
    await publish({ account: email, folder: "", phase: "full", fullSyncTotal: Math.max(total, done), fullSyncDone: done });
  }
  let changed = false;
  let sentChanged = false;
  for (const folder of folders) {
    const label = labelFor(folder.role, folder.path);
    const state = states.find((s) => s.account === email && s.folder === folder.id);
    let link = state?.deltaLink ?? null;
    // Once: see `repairOnce`. Read from the start, which writes every row of
    // the folder over and brings back the ones the copy had lost.
    const repairing = link != null && (folder.role === "trash" || folder.role === "junk") && repairDue(email, folder.id);
    if (repairing) link = null;
    // The folder was partway through its first read when the last pass ended.
    let resumed = link != null && state?.phase === "reading";
    let deltaLink: string | undefined;
    let folderChanged = false;
    for (;;) {
      if (worker.stop) return { sentChanged };
      /*
        A token for each page, and not one for the whole pass. The first read
        of a big mailbox takes hours and an access token lives about one. With
        one token taken at the start, the read of fifty thousand messages ran
        until the token ran out, failed with a 401, and was put down as "needs
        reconnect" on a mailbox whose sign-in was fine. The helper keeps a
        token for 45 minutes, so this costs nothing until a new one is due.
      */
      // Marked as background: the reader's own requests go first.
      const token = backgroundToken(await outlookAccessTokenFor(email));
      let page: Awaited<ReturnType<typeof listOutlookFolderDelta>>;
      try {
        page = await listOutlookFolderDelta(token, folder.id, link);
      } catch (err) {
        // Gone: Graph has forgotten this delta, as it does after a long
        // silence. The folder is read again from the start, which writes
        // every row over; without this the pass failed for ever on the
        // same link. A row the folder no longer holds is corrected when
        // it turns up in another folder's delta.
        const status = (err as { status?: number }).status;
        if (link && status === 410) {
          console.warn(`[mail-sync] ${email}: delta for ${folder.path} expired; reading the folder again`);
          link = null;
          continue;
        }
        // A place kept from a read that was cut short, which Graph no longer
        // takes: the folder is read from the start, once.
        if (link && resumed && (status === 400 || status === 404)) {
          console.warn(`[mail-sync] ${email}: the kept place in ${folder.path} is no longer good; reading the folder again`);
          link = null;
          resumed = false;
          continue;
        }
        throw err;
      }
      const { rows, removed, bodies } = await readPageEntries(token, page.entries, label);
      if (rows.length) {
        await storePageRows(email, rows, bodies);
        changed = true;
        folderChanged = true;
        if (folder.role === "sent") sentChanged = true;
        done += rows.length;
        if (firstTime) {
          await publish({ account: email, folder: "", phase: "full", fullSyncTotal: Math.max(total, done), fullSyncDone: done });
        }
      }
      if (await dropReplacedAndRemoved(email, rows, removed, label)) {
        changed = true;
        folderChanged = true;
        if (folder.role === "sent") sentChanged = true;
      }
      if (page.nextLink) {
        link = page.nextLink;
        /*
          The place is kept after every page, under a phase of its own. It
          was kept only in memory, and a folder's state was written when the
          folder was finished. So a read that was cut short, by an error or
          by the app being closed, began that folder again from its first
          message. A folder that takes longer to read than the app stays
          open was never finished at all: an inbox of forty thousand on a
          computer that is shut down each evening.
        */
        await publish({ account: email, folder: folder.id, phase: "reading", deltaLink: link, lastOkAt: Date.now() });
        continue;
      }
      deltaLink = page.deltaLink;
      break;
    }
    if (worker.stop) return { sentChanged };
    await publish({ account: email, folder: folder.id, phase: "live", deltaLink: deltaLink ?? link, lastOkAt: Date.now() });
    if (repairing) repairDone(email, folder.id);
    if (scope === "all" && folderChanged && (folder.role === "inbox" || folder.role === "sent")) {
      invalidateInboxCache();
      notifySyncChanged(email);
      changed = false;
    }
  }
  if (worker.stop) return { sentChanged };
  // An inbox-only pass says nothing about the whole: the first read may
  // still be under way, and its bar stays up.
  if (scope === "all") {
    /*
      A read that is complete has a count equal to its total, as the Gmail
      worker's has. The list tells a first read that is not finished by a count
      short of its total, in whatever phase, so the two numbers must agree
      here. Folder counts move while a read runs, and the sum of rows read is
      seldom the sum Graph gave at the start.
    */
    const whole = firstTime ? Math.max(total, done) : (overall?.fullSyncTotal ?? undefined);
    await publish({ account: email, folder: "", phase: "live", fullSyncTotal: whole, fullSyncDone: whole, lastOkAt: Date.now() });
    worker.firstReadDone = true;
  }
  if (changed) {
    invalidateInboxCache();
    notifySyncChanged(email);
  }
  return { sentChanged };
}

function rowFrom(m: GraphMessage, label: string | null): MailStoredMessage {
  const from = graphAddress(m.from);
  const at = Date.parse(m.receivedDateTime ?? m.sentDateTime ?? "") || Date.now();
  const labels: string[] = [];
  if (label) labels.push(label);
  if (m.isDraft && !labels.includes("DRAFT")) labels.push("DRAFT");
  const flagged = m.flag?.flagStatus === "flagged";
  if (flagged) labels.push("STARRED");
  return {
    messageId: m.id,
    threadId: m.conversationId || m.id,
    folder: "",
    uid: null,
    rfcMessageId: m.internetMessageId ?? null,
    fromName: from.name ?? "",
    fromEmail: from.email ?? "",
    to: graphAddresses(m.toRecipients).map((a) => ({ name: a.name ?? "", email: a.email })),
    cc: graphAddresses(m.ccRecipients).map((a) => ({ name: a.name ?? "", email: a.email })),
    bcc: graphAddresses(m.bccRecipients).map((a) => ({ name: a.name ?? "", email: a.email })),
    ...(m.replyTo ? { replyTo: graphAddresses(m.replyTo).map((a) => ({ name: a.name ?? "", email: a.email })) } : null),
    subject: (m.subject ?? "").trim(),
    snippet: (m.bodyPreview ?? "").trim().slice(0, 200),
    sentAt: at,
    hasAttachments: Boolean(m.hasAttachments),
    unread: m.isRead === false,
    starred: flagged,
    isDraft: Boolean(m.isDraft),
    labels,
  };
}

async function publish(state: Partial<MailSyncState> & { account: string; folder: string; phase: string }): Promise<void> {
  const full: MailSyncState = { ...state } as MailSyncState;
  await mailStore().sync.set(full).catch(() => undefined);
  notifySyncState(full);
}
