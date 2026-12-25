/**
 * Local-only mail composer drafts (IndexedDB). Not synced with Gmail/Outlook.
 * Survives refresh / tab close until send, explicit discard, or ~90 days idle.
 */

import { enqueueDraftWrite } from "@/lib/mail/draft-write-queue";
import type { MailRecipient } from "@/lib/mail/contact-list-types";
import { bodyHasContent, htmlToPlainText } from "@/lib/client-email-html";
import { newMailId } from "@/lib/mail/uuid";

const DB_NAME = "redd-plan-mail-drafts";
const DB_VERSION = 1;
const STORE = "drafts";

/** Drop drafts that haven't been edited for this long (editing resets the clock). */
export const DRAFT_MAX_IDLE_MS = 90 * 24 * 60 * 60 * 1000;

export type ThreadComposerMode = "reply" | "replyAll" | "forward";

/** Serializable attachment slice (matches ready DraftAttachment rows). */
export type DraftAttachmentSnapshot = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  progress: null;
  /** Empty when `error` is set. */
  contentBase64: string;
  /** A file that could not be read. It is kept, so that Send still stops at it. */
  error?: string;
};

type DraftBase = {
  key: string;
  updatedAt: number;
  /** Its files: see `readyAttachmentsForDraft`. */
  attachments: DraftAttachmentSnapshot[];
  /**
   * The message was handed to Outlook, and when.
   *
   * Not that it was sent — nobody here can know that. The send happens in
   * Outlook, usually in a mailbox this app holds no token for, which is the
   * reason the handover exists. What is recorded is the one thing that did
   * happen in this app, so a list of drafts can tell work that was never
   * finished from work that left by another door.
   */
  handedOver?: { at: number; account: string };
  /**
   * The message's own copy of the signature, as the editor's HTML, when the
   * writer changed it under the message. Absent: the saved signature of the
   * sending address, as in drafts saved before copies existed.
   */
  signatureHtml?: string;
};

export type ThreadMailDraft = DraftBase & {
  kind: "thread";
  account: string;
  threadId: string;
  mode: ThreadComposerMode;
  body: string;
  /**
   * The subject the writer set, when it is not the thread's own.
   *
   * Absent means the reply goes out under the name the thread already has.
   * Saved because the composer's state travels through this record — to the
   * floating card, to another thread and back, into a new window. If the
   * subject is left out of it, it comes back as the old one, and the
   * message goes out with that subject.
   */
  subject?: string;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  showCc: boolean;
  /** Blind copies. Absent in drafts saved before replies had them. */
  bccList?: MailRecipient[];
  editRecipients: boolean;
  includeSignature: boolean;
  fromAccount: string;
  replyFocus: boolean;
  /**
   * Where the caret was in the body, counted from the start.
   *
   * Carried so a message handed back from a pop-out opens in the place it
   * was left, rather than at one end of itself. Absent on a draft saved
   * before this existed, and on one nobody was in the middle of.
   */
  caret?: number;
  /**
   * The message a forward carries or a reply quotes, when the reader picked
   * one. Absent means the newest message in the thread.
   *
   * Carried so a forward handed to the floating card is still a forward of
   * the same message. Without it the card forwarded the newest one.
   */
  quoteMessageId?: string | null;
  /**
   * The draft at the provider that this one was opened from. The send
   * deletes it there. Without it here, a draft from Outlook that was closed
   * and opened again was sent, and the old draft stayed in Drafts.
   */
  importedFrom?: string;
  /** As on a new message, below: the scheduled reply that this one replaces. */
  replacesScheduled?: { account: string; id: string; sendAt: string };
};

export type ComposeMailDraft = DraftBase & {
  kind: "compose";
  from: string;
  subject: string;
  body: string;
  toList: MailRecipient[];
  ccList: MailRecipient[];
  bccList: MailRecipient[];
  showCc: boolean;
  showBcc: boolean;
  includeSignature: boolean;
  /**
   * Chat style, as an older draft of a new message holds it.
   *
   * The composer does not ask this for a new message. The question is about
   * replies that quote history, and a new message has none, so the first
   * reply asks it. Optional so that a draft saved by an older version still
   * reads back. Nothing sets it.
   */
  chatStyle?: boolean;
  /**
   * Opened with Edit on a scheduled message: that message, which this one
   * replaces when it is sent, and not before (lib/mail/scheduled-replace).
   */
  replacesScheduled?: { account: string; id: string; sendAt: string };
};

export type MailDraft = ThreadMailDraft | ComposeMailDraft;

export function threadDraftKey(account: string, threadId: string): string {
  return `thread:${account}:${threadId}`;
}

/**
 * The one key that all new-message drafts of older versions shared. It is
 * still read, so that a draft from an older version is not lost. Nothing
 * writes to it.
 */
export const COMPOSE_DRAFT_KEY = "compose";

/** A key of its own for each new message being written. */
export function composeDraftKey(id: string): string {
  return `compose:${id}`;
}

export function newComposeDraftKey(): string {
  return composeDraftKey(newMailId());
}

export function isComposeDraftKey(key: string): boolean {
  return key === COMPOSE_DRAFT_KEY || key.startsWith("compose:");
}

/** In-memory index of thread draft keys for list badges. */
const threadDraftKeys = new Set<string>();
const draftListeners = new Set<() => void>();
let keysLoaded = false;
let keysLoadPromise: Promise<void> | null = null;
/** Stable snapshot for useSyncExternalStore. */
let threadDraftKeysSnapshot: ReadonlySet<string> = new Set();

function rebuildThreadDraftKeysSnapshot(): void {
  threadDraftKeysSnapshot = new Set(threadDraftKeys);
}

function notifyDraftListeners(): void {
  for (const listener of draftListeners) listener();
}

/**
 * The badge index holds only thread drafts, and its snapshot changes
 * reference only when the set really changes — the rows reading it
 * through useSyncExternalStore re-render on membership, not on every
 * save of a body.
 */
function updateThreadDraftKey(key: string, present: boolean): void {
  if (!key.startsWith("thread:")) return;
  const had = threadDraftKeys.has(key);
  if (present === had) return;
  if (present) threadDraftKeys.add(key);
  else threadDraftKeys.delete(key);
  rebuildThreadDraftKeysSnapshot();
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Delete drafts whose updatedAt is older than DRAFT_MAX_IDLE_MS, then refresh
 * the in-memory thread-key index used by list badges.
 */
async function loadAndPruneDrafts(): Promise<void> {
  try {
    const db = await openDb();
    try {
      const cutoff = Date.now() - DRAFT_MAX_IDLE_MS;
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const all = await idbRequest<MailDraft[]>(store.getAll());
      const nextKeys = new Set<string>();
      for (const draft of all) {
        if (!draft || typeof draft.key !== "string") continue;
        const updatedAt =
          typeof draft.updatedAt === "number" ? draft.updatedAt : 0;
        if (updatedAt < cutoff) {
          store.delete(draft.key);
          continue;
        }
        if (draft.key.startsWith("thread:")) {
          nextKeys.add(draft.key);
        }
      }
      await txDone(tx);
      threadDraftKeys.clear();
      for (const key of nextKeys) threadDraftKeys.add(key);
      rebuildThreadDraftKeysSnapshot();
    } finally {
      db.close();
    }
  } catch {
    /* ignore */
  }
  keysLoaded = true;
  notifyDraftListeners();
}

function ensureThreadDraftKeysLoaded(): void {
  if (keysLoaded || keysLoadPromise) return;
  keysLoadPromise = loadAndPruneDrafts().finally(() => {
    keysLoadPromise = null;
  });
}

/** Quiet prune + badge index refresh (safe to call from Mail mount). */
export function pruneExpiredMailDrafts(): void {
  ensureThreadDraftKeysLoaded();
}

export function subscribeMailDrafts(onStoreChange: () => void): () => void {
  draftListeners.add(onStoreChange);
  ensureThreadDraftKeysLoaded();
  return () => {
    draftListeners.delete(onStoreChange);
  };
}

export function getThreadDraftKeysSnapshot(): ReadonlySet<string> {
  return threadDraftKeysSnapshot;
}

export function hasThreadDraft(account: string, threadId: string): boolean {
  return threadDraftKeys.has(threadDraftKey(account, threadId));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error ?? new Error("Couldn't open drafts database"));
  });
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

export function getDraft(key: string): Promise<MailDraft | null> {
  // Behind the queue: a hydrate right after Send must not read the row the
  // queued delete is about to remove.
  return enqueueDraftWrite(key, () => readDraft(key));
}

async function readDraft(key: string): Promise<MailDraft | null> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readonly");
      const raw = await idbRequest<MailDraft | undefined>(
        tx.objectStore(STORE).get(key)
      );
      if (!raw) return null;
      const updatedAt =
        typeof raw.updatedAt === "number" ? raw.updatedAt : 0;
      if (updatedAt < Date.now() - DRAFT_MAX_IDLE_MS) {
        // Stale — drop it (deleteDraft also updates the badge index).
        void deleteDraft(key);
        return null;
      }
      return raw;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * Every draft we hold, newest first.
 *
 * The Drafts view needs this. Expired ones are dropped on the way out rather
 * than shown and then vanishing when they are next opened.
 */
export async function listMailDrafts(): Promise<MailDraft[]> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readonly");
      const rows = await idbRequest<MailDraft[]>(
        tx.objectStore(STORE).getAll()
      );
      const cutoff = Date.now() - DRAFT_MAX_IDLE_MS;
      return (rows ?? [])
        .filter((row) => (row?.updatedAt ?? 0) >= cutoff)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Addresses as a reader tells them apart: lower case, in order. */
function addressesOf(list: MailRecipient[] | undefined): string[] {
  return (list ?? []).map((r) =>
    (r.kind === "email" ? r.email : `list:${r.listId}`).trim().toLowerCase()
  );
}

/**
 * What a draft says, as the reader would tell two versions apart: who it is
 * from and to, the subject, the words and pictures, the files, and whether it went to
 * Outlook.
 *
 * Not the markup, and not the composer's own state — where the caret was,
 * whether the Cc row is showing, fields an older version wrote. Those change
 * when a draft is only opened.
 */
function draftContent(draft: MailDraft): string {
  const words = htmlToPlainText(draft.body ?? "").replace(/\s+/g, " ").trim();
  const files = (draft.attachments ?? []).map((a) => `${a.filename}:${a.size}`);
  // The pictures in the text, by their addresses alone: the editor can write
  // the rest of the tag again when it only opens the draft.
  const pictures = [...(draft.body ?? "").matchAll(/<img\b[^>]*?\ssrc\s*=\s*["']([^"']*)/gi)].map(
    (m) => `${m[1].length}:${m[1].slice(-32)}`
  );
  const common = {
    words,
    pictures,
    to: addressesOf(draft.toList),
    cc: addressesOf(draft.ccList),
    files,
    handedOver: draft.handedOver?.at ?? null,
  };
  return JSON.stringify(
    draft.kind === "compose"
      ? {
          ...common,
          from: draft.from ?? "",
          subject: draft.subject.trim(),
          bcc: addressesOf(draft.bccList),
        }
      : {
          ...common,
          account: draft.account,
          threadId: draft.threadId,
          mode: draft.mode,
          subject: draft.subject?.trim() ?? "",
        }
  );
}

/**
 * Whether two drafts say the same thing.
 *
 * Opening a draft writes it back — the composer's fields fill in, and that
 * is a change to the autosave. The Drafts list shows the newest first. If
 * every save stamps the time, a draft moves to the top when it is only
 * looked at. So its time moves only when what it says changes.
 */
export function sameDraftContent(a: MailDraft, b: MailDraft): boolean {
  return a.kind === b.kind && draftContent(a) === draftContent(b);
}

/**
 * Said on the window after a draft is written or deleted. The desktop app
 * keeps a copy of an Exchange draft on the server from these
 * (`apps/mail/src/exchange-draft-copy.ts`). This file runs in a web
 * host too, so it only says what happened.
 */
export const MAIL_DRAFT_WRITTEN_EVENT = "dh-mail-draft-written";
export const MAIL_DRAFT_DELETED_EVENT = "dh-mail-draft-deleted";

function announceDraft(name: string, detail: { draft: MailDraft } | { key: string }): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

export function setDraft(draft: MailDraft): Promise<void> {
  // Queued per key — see draft-write-queue. The save on a pause in the
  // typing and the delete on Send must land in the order they were asked
  // for, or the sent message comes back as a draft. The read that decides
  // the time is in the same queue, so it sees every save asked for before
  // it.
  return enqueueDraftWrite(draft.key, async () => {
    try {
      const db = await openDb();
      try {
        // Two transactions, not one: a transaction can close while a
        // promise is awaited between its requests. The queue keeps the
        // pair in order.
        const stored = await idbRequest<MailDraft | undefined>(
          db.transaction(STORE, "readonly").objectStore(STORE).get(draft.key)
        );
        // Written in full every time — the caret and the rest travel in it
        // to a pop-out — but dated only by a change in what it says.
        const updatedAt =
          stored && sameDraftContent(stored, draft)
            ? stored.updatedAt
            : Date.now();
        const tx = db.transaction(STORE, "readwrite");
        await idbRequest(tx.objectStore(STORE).put({ ...draft, updatedAt }));
      } finally {
        db.close();
      }
      if (draft.kind === "thread") {
        updateThreadDraftKey(draft.key, true);
      }
      announceDraft(MAIL_DRAFT_WRITTEN_EVENT, { draft });
      // Every save, not only a thread badge flipping: the Drafts list
      // reads through the same subscription, and a compose draft that
      // was written or discarded never reached it — the row stood in
      // the list after the bin had done its work.
      notifyDraftListeners();
    } catch {
      /* private mode / quota — drafts are best-effort */
    }
  });
}

/**
 * Mark a draft as handed to Outlook. Quiet where there is no draft: a
 * handover from a composer that has not saved one yet is nothing to record.
 */
export async function markDraftHandedOver(
  key: string,
  account: string
): Promise<void> {
  const draft = await getDraft(key);
  if (!draft) return;
  await setDraft({ ...draft, handedOver: { at: Date.now(), account } });
}

/** The keys of every draft that went to Outlook, newest first. */
export async function listHandedOverDraftKeys(): Promise<string[]> {
  return (await listMailDrafts())
    .filter((draft) => draft.handedOver)
    .map((draft) => draft.key);
}

export function deleteDraft(key: string): Promise<void> {
  // Queued behind any save still in the air for this key — see setDraft.
  return enqueueDraftWrite(key, async () => {
    try {
      const db = await openDb();
      try {
        const tx = db.transaction(STORE, "readwrite");
        await idbRequest(tx.objectStore(STORE).delete(key));
      } finally {
        db.close();
      }
      updateThreadDraftKey(key, false);
      notifyDraftListeners();
      announceDraft(MAIL_DRAFT_DELETED_EVENT, { key });
    } catch {
      /* ignore */
    }
  });
}

/**
 * Drop every draft of one account: a reply by the thread it answers, a new
 * message by the address it is from. An unsent draft holds its attachments,
 * so this runs when the account is disconnected.
 */
export async function deleteAccountDrafts(account: string): Promise<void> {
  let rows: MailDraft[] = [];
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readonly");
      rows =
        (await idbRequest<MailDraft[]>(tx.objectStore(STORE).getAll())) ?? [];
    } finally {
      db.close();
    }
  } catch {
    return;
  }
  const mine = rows.filter((row) =>
    row.kind === "thread" ? row.account === account : row.from === account
  );
  await Promise.all(mine.map((row) => deleteDraft(row.key)));
}

/**
 * The files of a draft to store: not one that is still being read. One that
 * could not be read is kept with its error. Left out, it would be gone from
 * the strip when the draft opened again, and Send would say nothing.
 */
export function readyAttachmentsForDraft(
  items: Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    contentBase64?: string;
    error?: string;
  }>
): DraftAttachmentSnapshot[] {
  return items
    .filter((a) => a.contentBase64 || a.error)
    .map((a) => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      progress: null,
      contentBase64: a.error ? "" : a.contentBase64!,
      ...(a.error ? { error: a.error } : null),
    }));
}

function recipientsSignature(list: MailRecipient[]): string {
  return JSON.stringify(list);
}

export function isThreadDraftEmpty(
  draft: Omit<ThreadMailDraft, "key" | "updatedAt" | "kind">,
  defaultTo: MailRecipient[],
  defaultCc: MailRecipient[]
): boolean {
  if (bodyHasContent(draft.body)) return false;
  if (draft.subject?.trim()) return false;
  if (draft.attachments.length) return false;
  if (recipientsSignature(draft.toList) !== recipientsSignature(defaultTo)) {
    return false;
  }
  if (recipientsSignature(draft.ccList) !== recipientsSignature(defaultCc)) {
    return false;
  }
  if (draft.bccList?.length) return false;
  return true;
}

export function isComposeDraftEmpty(
  draft: Omit<ComposeMailDraft, "key" | "updatedAt" | "kind">
): boolean {
  if (bodyHasContent(draft.body)) return false;
  if (draft.subject.trim()) return false;
  if (draft.attachments.length) return false;
  if (draft.toList.length || draft.ccList.length || draft.bccList.length) {
    return false;
  }
  return true;
}

/** Upsert or delete a thread draft depending on whether it still has content. */
export async function saveThreadDraft(
  draft: Omit<ThreadMailDraft, "updatedAt">,
  defaultTo: MailRecipient[],
  defaultCc: MailRecipient[],
  /**
   * Keep a draft that says nothing yet. The hand-over to the floating card
   * asks for this: the card opens from the draft, and with no draft it has
   * no composer to show.
   */
  keepEmpty = false
): Promise<void> {
  const { key, kind: _kind, ...rest } = draft;
  if (!keepEmpty && isThreadDraftEmpty(rest, defaultTo, defaultCc)) {
    await deleteDraft(key);
    return;
  }
  await setDraft({ ...draft, updatedAt: Date.now() });
}

export async function saveComposeDraft(
  draft: Omit<ComposeMailDraft, "updatedAt">
): Promise<void> {
  const { key, kind: _kind, ...rest } = draft;
  if (isComposeDraftEmpty(rest)) {
    await deleteDraft(key);
    return;
  }
  await setDraft({ ...draft, updatedAt: Date.now() });
}
