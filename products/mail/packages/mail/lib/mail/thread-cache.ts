/**
 * Thread-body cache: small RAM hot set + IndexedDB for recent opens / prefetch.
 *
 * Freshness is the inbox list tip (`lastAt`): if it matches what we cached
 * against, reopen skips the network.
 *
 * Disk survives reload so the top of the list and recently opened threads
 * stay instant across sessions (Outlook-style local store, scoped).
 */

import type { MailThreadDetail } from "@/lib/mail/types";
import { isPendingLocalMessage } from "@/lib/mail/local-message";
import { ownMailIdentity } from "@/lib/own-addresses";
import { detailWithoutHeldBack } from "@/lib/mail/local-thread";
import { pauseCutOffForThread } from "@/lib/mail/pause-cut-off";

export type MailThreadCacheEntry = {
  thread: MailThreadDetail;
  /** List `lastAt` (or newest message time) when this entry was validated. */
  tipAt: string;
  /** UTF-8 byte length of the serialized thread (for the size budget). */
  bytes: number;
  /** Whose addresses were ours when the thread was worked out. See `ownKey`. */
  own: string;
  /** The pause cut-off it was read under, or "". See `heldBackKey`. */
  heldBack: string;
};

type StoredThreadBody = {
  key: string;
  account: string;
  threadId: string;
  tipAt: string;
  thread: MailThreadDetail;
  bytes: number;
  updatedAt: number;
  own?: string;
  heldBack?: string;
};

/** Tiny row per body. Eviction reads these, so it never loads message bodies. */
type StoredThreadMeta = {
  key: string;
  bytes: number;
  updatedAt: number;
};

const DB_NAME = "redd-plan-mail-thread-bodies";
// 3: thread details gained `providerDraft`. A cached thread from before it
// existed can never have one, and a fresh cache entry stops the refetch that
// would find it — so the old entries have to go.
//
// 4: what a thread holds is not only what the provider said. `reply.to` is
// worked out here, and so is the folding of a message cc'd to yourself into
// one bubble. An entry is kept while the conversation has not changed, and a
// conversation does not change because we changed our minds about it — so a
// thread opened before either change keeps answering with the old one.
//
// The rule this is the third instance of: derived data in the cache, and a
// freshness test that only asks about the provider. Anything worked out on
// the way in has to be versioned on the way in too.
//
// 5: what a paused mailbox holds back is left out of the thread too
// (pause-cut-off.ts). A thread read during quiet hours kept that cut after
// they ended, because the list's tip did not change: the reply that came in
// stayed missing from the conversation while the list showed it (Mikkel,
// 2026-11-11). Entries from before `heldBack` cannot say what they left out.
//
// 6: `providerDraft` names its files and carries its pictures. A draft from
// an older entry opened in the composer without them.
//
// 7: a scheduled message is no longer a `providerDraft`. An older entry put
// its words in the reply box.
const DB_VERSION = 7;
const STORE = "bodies";
const META_STORE = "meta";

/** Hot set in RAM — recently touched only. */
const MAX_RAM_ENTRIES = 40;
const MAX_RAM_BYTES = 24 * 1024 * 1024;

/** Persistent store — first-page prefetch + recent opens. */
const MAX_DISK_ENTRIES = 250;
const MAX_DISK_BYTES = 200 * 1024 * 1024;
const MAX_DISK_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/*
  Which side a bubble sits on, the "You" label, and the folding of a copy
  to yourself all ask whether an address is ours. That answer is in the
  cached thread, and it changes without the conversation changing: an alias
  is added, or the Exchange directory answers after the first threads were
  fetched. So each entry keeps the own addresses it was worked out with, and
  an entry made with other ones is not used. Without this, a reader's own
  mail stays on the left in threads opened before they add an alias.
*/
function ownKey(): string {
  const { addresses, domains } = ownMailIdentity();
  return `${addresses.join(",")}|${domains.join(",")}`;
}

/*
  A paused mailbox's thread leaves out the mail the pause holds back, from
  the cut-off on (pause-cut-off.ts). When the pause ends the conversation
  has not changed, so the list's tip does not change either, and a thread
  read during the pause was used as it was. Each entry keeps the cut-off it
  was read under, and one read under another is not used, as with `ownKey`.
*/
function heldBackKey(account: string, threadId: string): string {
  const cut = pauseCutOffForThread(account, threadId);
  return cut == null ? "" : String(cut);
}

const cache = new Map<string, MailThreadCacheEntry>();
/** Insertion / touch order — oldest at the front. */
const order: string[] = [];
let totalBytes = 0;

function cacheKey(account: string, threadId: string): string {
  return `${account}|${threadId}`;
}

function measureThreadBytes(thread: MailThreadDetail): number {
  try {
    return new Blob([JSON.stringify(thread)]).size;
  } catch {
    return 0;
  }
}

function touch(key: string): void {
  const i = order.indexOf(key);
  if (i >= 0) order.splice(i, 1);
  order.push(key);
}

function evictRamOverflow(): void {
  while (
    order.length > 0 &&
    (order.length > MAX_RAM_ENTRIES || totalBytes > MAX_RAM_BYTES)
  ) {
    const oldest = order.shift();
    if (!oldest) break;
    const entry = cache.get(oldest);
    if (entry) totalBytes -= entry.bytes;
    cache.delete(oldest);
  }
}

function putRam(
  account: string,
  threadId: string,
  thread: MailThreadDetail,
  tipAt: string,
  bytes: number,
  own: string,
  heldBack: string
): MailThreadCacheEntry {
  const key = cacheKey(account, threadId);
  const prev = cache.get(key);
  if (prev) totalBytes -= prev.bytes;
  const entry: MailThreadCacheEntry = { thread, tipAt, bytes, own, heldBack };
  cache.set(key, entry);
  totalBytes += bytes;
  touch(key);
  evictRamOverflow();
  return entry;
}

/**
 * Remove optimistic `local-*` send placeholders from a cached thread.
 * Pending sends live in the persistent SQLite outbox across thread switches
 * and app restarts, not in the thread body cache.
 */
function withoutPendingLocal(thread: MailThreadDetail): MailThreadDetail {
  const messages = thread.messages.filter((m) => !isPendingLocalMessage(m.id));
  if (messages.length === thread.messages.length) return thread;
  return { ...thread, messages };
}

/**
 * The thread as the cache may keep it and give it: with no message that
 * is only waiting here to be sent, and with none that a paused mailbox
 * holds back. The same object when there is nothing to take out.
 */
function forCache(thread: MailThreadDetail): MailThreadDetail {
  const sent = withoutPendingLocal(thread);
  const trimmed = detailWithoutHeldBack(sent);
  return trimmed.held ? trimmed.detail : sent;
}

export function tipAtFromThread(thread: MailThreadDetail): string {
  for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
    if (!isPendingLocalMessage(thread.messages[i].id)) {
      return thread.messages[i].sentAt ?? "";
    }
  }
  return "";
}

/** Sync RAM lookup only. Prefer `loadCachedMailThread` when disk hydrate is OK. */
export function getCachedMailThread(
  account: string,
  threadId: string
): MailThreadCacheEntry | null {
  const key = cacheKey(account, threadId);
  const entry = cache.get(key);
  if (!entry || entry.own !== ownKey() || entry.heldBack !== heldBackKey(account, threadId)) return null;
  touch(key);
  const clean = forCache(entry.thread);
  return clean === entry.thread ? entry : { ...entry, thread: clean, tipAt: tipAtFromThread(clean) };
}

/** One connection for the session — open/close per operation is not free. */
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // The cache is best-effort, so every version starts clean rather than
      // migrating: v1 kept no meta rows, and v2 predates `providerDraft`.
      if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
      if (db.objectStoreNames.contains(META_STORE)) {
        db.deleteObjectStore(META_STORE);
      }
      db.createObjectStore(STORE, { keyPath: "key" });
      const meta = db.createObjectStore(META_STORE, { keyPath: "key" });
      meta.createIndex("updatedAt", "updatedAt", { unique: false });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () =>
      reject(req.error ?? new Error("Couldn't open thread body database"));
  });
  dbPromise = pending.catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("Transaction failed"));
  });
}

async function idbGet(key: string): Promise<StoredThreadBody | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const raw = await idbRequest<StoredThreadBody | undefined>(
      tx.objectStore(STORE).get(key)
    );
    if (!raw?.thread) return null;
    if (
      typeof raw.updatedAt !== "number" ||
      raw.updatedAt < Date.now() - MAX_DISK_AGE_MS
    ) {
      void idbDelete(key);
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

async function idbDelete(key: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, META_STORE], "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.objectStore(META_STORE).delete(key);
    await txDone(tx);
  } catch {
    /* best-effort */
  }
}

/**
 * Trim the store to the entry / byte / age budget. Reads meta rows only —
 * never the bodies, which is what made this expensive when it ran per write.
 */
async function evictDiskOverflow(db: IDBDatabase): Promise<void> {
  const tx = db.transaction([STORE, META_STORE], "readwrite");
  const bodies = tx.objectStore(STORE);
  const meta = tx.objectStore(META_STORE);
  // Index order is oldest → newest by updatedAt.
  const all = await idbRequest<StoredThreadMeta[]>(
    meta.index("updatedAt").getAll()
  );
  if (!all.length) return;

  let total = all.reduce((n, row) => n + (row.bytes || 0), 0);
  const cutoff = Date.now() - MAX_DISK_AGE_MS;
  const keep: StoredThreadMeta[] = [];

  const drop = (row: StoredThreadMeta) => {
    bodies.delete(row.key);
    meta.delete(row.key);
    total -= row.bytes || 0;
  };

  for (const row of all) {
    if ((row.updatedAt || 0) < cutoff) drop(row);
    else keep.push(row);
  }

  while (keep.length > MAX_DISK_ENTRIES || total > MAX_DISK_BYTES) {
    const oldest = keep.shift();
    if (!oldest) break;
    drop(oldest);
  }

  await txDone(tx);
}

/** Eviction is amortized: a write does not pay for it. */
const EVICT_AFTER_WRITES = 25;
const EVICT_MIN_INTERVAL_MS = 60_000;
let writesSinceEvict = 0;
let lastEvictAt = 0;
let evicting = false;

async function maybeEvictDisk(db: IDBDatabase): Promise<void> {
  writesSinceEvict += 1;
  if (evicting) return;
  const now = Date.now();
  if (
    writesSinceEvict < EVICT_AFTER_WRITES &&
    now - lastEvictAt < EVICT_MIN_INTERVAL_MS
  ) {
    return;
  }
  evicting = true;
  writesSinceEvict = 0;
  lastEvictAt = now;
  try {
    await evictDiskOverflow(db);
  } catch {
    /* best-effort */
  } finally {
    evicting = false;
  }
}

async function idbPut(row: StoredThreadBody): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, META_STORE], "readwrite");
    tx.objectStore(STORE).put(row);
    tx.objectStore(META_STORE).put({
      key: row.key,
      bytes: row.bytes,
      updatedAt: row.updatedAt,
    } satisfies StoredThreadMeta);
    await txDone(tx);
    await maybeEvictDisk(db);
  } catch {
    /* private mode / quota — cache is best-effort */
  }
}

/**
 * RAM first, then IndexedDB. Promotes a disk hit into the hot set.
 */
export async function loadCachedMailThread(
  account: string,
  threadId: string
): Promise<MailThreadCacheEntry | null> {
  const ram = getCachedMailThread(account, threadId);
  if (ram) return ram;

  const key = cacheKey(account, threadId);
  const stored = await idbGet(key);
  // No `own` is an entry from before this check: worked out with unknown
  // addresses, so not used either.
  if (!stored || stored.own !== ownKey()) return null;
  if ((stored.heldBack ?? "") !== heldBackKey(account, threadId)) return null;

  const clean = forCache(stored.thread);
  const stripped = clean !== stored.thread;
  if (stripped && !clean.messages.length) {
    void idbDelete(key);
    return null;
  }
  const tip = stripped ? tipAtFromThread(clean) : stored.tipAt || tipAtFromThread(clean);
  const bytes = stripped ? measureThreadBytes(clean) : stored.bytes || measureThreadBytes(clean);
  if (stripped) {
    void idbPut({
      ...stored,
      thread: clean,
      tipAt: tip,
      bytes,
      updatedAt: Date.now(),
    });
  }

  return putRam(
    account,
    threadId,
    clean,
    tip,
    bytes,
    stored.own,
    stored.heldBack ?? ""
  );
}

export function setCachedMailThread(
  account: string,
  threadId: string,
  thread: MailThreadDetail,
  tipAt?: string | null
): void {
  const clean = forCache(thread);
  const stripped = clean !== thread;
  if (stripped && !clean.messages.length) return;
  const cleanTip = tipAtFromThread(clean);
  const tip =
    stripped && tipAt && cleanTip && Date.parse(tipAt) > Date.parse(cleanTip)
      ? cleanTip
      : tipAt || cleanTip;
  const own = ownKey();
  const heldBack = heldBackKey(account, threadId);
  const key = cacheKey(account, threadId);
  const prev = cache.get(key);
  // The open pane re-runs this on every render pass. Same object, same tip —
  // nothing new to store, so skip the serialize and the disk write.
  const sameMessages =
    prev?.thread === clean ||
    (stripped &&
      prev != null &&
      prev.thread.messages.length === clean.messages.length &&
      prev.thread.messages[prev.thread.messages.length - 1]?.id ===
        clean.messages[clean.messages.length - 1]?.id);
  if (prev && sameMessages && prev.tipAt === tip && prev.own === own && prev.heldBack === heldBack) {
    touch(key);
    return;
  }
  const bytes = measureThreadBytes(clean);
  putRam(account, threadId, clean, tip, bytes, own, heldBack);
  void idbPut({
    key,
    account,
    threadId,
    tipAt: tip,
    thread: clean,
    bytes,
    updatedAt: Date.now(),
    own,
    heldBack,
  });
}

/**
 * Drop everything cached for one account. The keys start with the address,
 * so one range covers both stores.
 */
export async function forgetAccountThreadBodies(
  account: string
): Promise<void> {
  const prefix = `${account}|`;
  for (const key of [...cache.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const entry = cache.get(key);
    if (entry) totalBytes -= entry.bytes;
    cache.delete(key);
    const i = order.indexOf(key);
    if (i >= 0) order.splice(i, 1);
  }
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, META_STORE], "readwrite");
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    tx.objectStore(STORE).delete(range);
    tx.objectStore(META_STORE).delete(range);
    await txDone(tx);
  } catch {
    /* best-effort */
  }
}

export function invalidateCachedMailThread(
  account: string,
  threadId: string
): void {
  const key = cacheKey(account, threadId);
  const entry = cache.get(key);
  if (entry) {
    totalBytes -= entry.bytes;
    cache.delete(key);
    const i = order.indexOf(key);
    if (i >= 0) order.splice(i, 1);
  }
  void idbDelete(key);
}

/** True when cache can be shown as authoritative (skip network). */
export function isMailThreadCacheFresh(
  entry: MailThreadCacheEntry,
  listTipAt: string | undefined,
  focusMessageId?: string
): boolean {
  if (
    focusMessageId &&
    !entry.thread.messages.some((m) => m.id === focusMessageId)
  ) {
    return false;
  }
  // Nothing to show: no messages and no draft. It was kept while its only
  // message was scheduled, and it can be a draft or a sent message since.
  if (!entry.thread.messages.length && !entry.thread.providerDraft) return false;
  // No list tip yet — trust the session cache.
  if (!listTipAt) return true;
  return entry.tipAt === listTipAt;
}
