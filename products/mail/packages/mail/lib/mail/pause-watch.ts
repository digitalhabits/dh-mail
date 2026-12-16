/**
 * Threads allowed to receive replies while their mailbox is paused.
 *
 * A pause holds back new mail so the reader stays in control of when work
 * arrives (quiet-hours.ts, pause-cut-off.ts). Sometimes one specific thread
 * needs to come through — for example, a student submitting an assignment
 * overnight while the work mailbox is paused.
 *
 * Marking a thread (or an outgoing message before Send) exempts only that
 * conversation from the mailbox's pause cut-off and polls only that
 * conversation while paused. Each watch expires after `WATCH_TTL_MS` (7 days)
 * so exceptions never turn into a permanent bypass.
 *
 * Stored in localStorage under `MAIL_PAUSE_WATCH_KEY` so the sync reader,
 * list view, thread pane, and pop-out windows all agree immediately.
 */

import {
  accountPauseRow,
  mailPauseVerdictForAccount,
  quietHoursForAccount,
  type MailPauseState,
} from "@/lib/mail/quiet-hours";
import {
  MAIL_PAUSE_PEOPLE_WATCH_KEY as PEOPLE_STORAGE_KEY,
  MAIL_PAUSE_WATCH_KEY as STORAGE_KEY,
} from "@/lib/mail/storage-keys";
import { threadPeople, type PersonRow } from "@/lib/mail/person-participants";
import type { MailThreadDetail, MailThreadSummary } from "@/lib/mail/types";
import { isOwnPersonalAddress, normalizeEmail } from "@/lib/own-addresses";

/** A watch expires after 7 days unless renewed or turned off sooner. */
export const WATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type PausedThreadWatch = {
  /** Stable identifier for this watch entry. */
  id: string;
  /** Lowercase mailbox address. */
  account: string;
  /** Conversation id when known. Empty while waiting for a newly sent mail's id. */
  threadId?: string;
  /** RFC Message-ID (e.g. `<id@example.org>`) for a newly sent mail before its threadId is known. */
  rfcMessageId?: string;
  /** Normalized subject fallback for matching a newly sent mail whose server rewrote Message-ID. */
  subject?: string;
  /** Lowercase recipient emails fallback for matching a newly sent mail. */
  to?: string[];
  /** Epoch ms when the watch was added or renewed. */
  addedAt: number;
  /** Epoch ms when the watch expires automatically. */
  expiresAt: number;
  /** Epoch ms when the thread was last archived, so old replies do not pull it back. */
  archivedAt?: number;
};

const listeners = new Set<() => void>();
const peopleListeners = new Set<() => void>();
let storageHooked = false;
/** Stable snapshot for useSyncExternalStore. */
let cached: PausedThreadWatch[] | null = null;
/** Stable snapshot for person/group pause watches. */
let cachedPeople: PausedPersonWatch[] | null = null;

function normEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeWatchSubject(subject: string): string {
  return subject
    .replace(/^(?:(?:re|fw|fwd|sv|vs)\s*:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function notify(): void {
  for (const fn of listeners) fn();
}

function notifyPeople(): void {
  for (const fn of peopleListeners) fn();
}

function hookStorage(): void {
  if (storageHooked || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  storageHooked = true;
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY || e.key === null) {
      cached = null;
      notify();
    }
    if (e.key === PEOPLE_STORAGE_KEY || e.key === null) {
      cachedPeople = null;
      notifyPeople();
    }
  });
}

function newWatchId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    /* fallback below */
  }
  return `w-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function parseEntry(raw: unknown): PausedThreadWatch | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const account = typeof r.account === "string" ? normEmail(r.account) : "";
  if (!account) return null;
  const threadId = typeof r.threadId === "string" && r.threadId.trim() ? r.threadId.trim() : undefined;
  const rfcMessageId =
    typeof r.rfcMessageId === "string" && r.rfcMessageId.trim() ? r.rfcMessageId.trim() : undefined;
  const subject = typeof r.subject === "string" && r.subject.trim() ? r.subject.trim() : undefined;
  const to = Array.isArray(r.to)
    ? r.to
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map(normEmail)
    : undefined;
  if (!threadId && !rfcMessageId && !subject) return null;
  const addedAt = typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : Date.now();
  const expiresAt =
    typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt)
      ? r.expiresAt
      : addedAt + WATCH_TTL_MS;
  const archivedAt =
    typeof r.archivedAt === "number" && Number.isFinite(r.archivedAt)
      ? r.archivedAt
      : undefined;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : newWatchId();
  return {
    id,
    account,
    ...(threadId ? { threadId } : null),
    ...(rfcMessageId ? { rfcMessageId } : null),
    ...(subject ? { subject } : null),
    ...(to?.length ? { to } : null),
    addedAt,
    expiresAt,
    ...(archivedAt != null ? { archivedAt } : null),
  };
}

function readRaw(): PausedThreadWatch[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PausedThreadWatch[] = [];
    for (const item of parsed) {
      const entry = parseEntry(item);
      if (entry) out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function writeAll(entries: PausedThreadWatch[]): void {
  cached = entries.slice().sort((a, b) => b.addedAt - a.addedAt);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cached));
  } catch {
    /* quota / private mode */
  }
  notify();
}

/** Drop expired entries from a list. Pure. */
export function pruneExpiredWatches(
  entries: readonly PausedThreadWatch[],
  now = Date.now()
): PausedThreadWatch[] {
  return entries.filter((w) => w.expiresAt > now);
}

/** Active watches, newest first. Prunes expired entries lazily. */
export function listPausedWatches(now = Date.now()): PausedThreadWatch[] {
  hookStorage();
  if (cached) {
    if (cached.every((w) => w.expiresAt > now)) return cached;
    const pruned = pruneExpiredWatches(cached, now);
    writeAll(pruned);
    return cached;
  }
  const raw = readRaw();
  const active = pruneExpiredWatches(raw, now).sort((a, b) => b.addedAt - a.addedAt);
  if (active.length !== raw.length) {
    writeAll(active);
  } else {
    cached = active;
  }
  return cached ?? active;
}

/** Reset the in-memory cache (for tests that mutate localStorage directly). */
export function resetPausedWatchesCache(): void {
  cached = null;
  cachedPeople = null;
}

export function subscribePausedWatches(onChange: () => void): () => void {
  hookStorage();
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** True when `(account, threadId)` is currently allowed through a pause. */
export function isThreadWatchedWhilePaused(
  account: string,
  threadId: string,
  now = Date.now()
): boolean {
  const email = normEmail(account);
  const id = threadId.trim();
  if (!email || !id) return false;
  return listPausedWatches(now).some((w) => w.account === email && w.threadId === id);
}

/** All active watched threadIds for one mailbox. */
export function watchedThreadIdsFor(account: string, now = Date.now()): string[] {
  const email = normEmail(account);
  if (!email) return [];
  const ids: string[] = [];
  for (const w of listPausedWatches(now)) {
    if (w.account === email && w.threadId) ids.push(w.threadId);
  }
  return ids;
}

/** Pending watches for a mailbox whose threadId has not been discovered yet. */
export function pendingWatchesFor(account: string, now = Date.now()): PausedThreadWatch[] {
  const email = normEmail(account);
  if (!email) return [];
  return listPausedWatches(now).filter((w) => w.account === email && !w.threadId);
}

/** Add or renew a watch on a thread (or a newly sent mail before its threadId is known). */
export function watchThreadWhilePaused(input: {
  account: string;
  threadId?: string;
  rfcMessageId?: string;
  subject?: string;
  to?: string[];
  now?: number;
  ttlMs?: number;
}): PausedThreadWatch | null {
  const email = normEmail(input.account);
  if (!email) return null;
  const threadId = input.threadId?.trim() || undefined;
  const rfcMessageId = input.rfcMessageId?.trim() || undefined;
  const subject = input.subject ? normalizeWatchSubject(input.subject) || undefined : undefined;
  const to = input.to?.map(normEmail).filter(Boolean);
  if (!threadId && !rfcMessageId && !subject) return null;

  const now = input.now ?? Date.now();
  const expiresAt = now + (input.ttlMs ?? WATCH_TTL_MS);
  const current = pruneExpiredWatches(readRaw(), now);
  const filtered = current.filter((w) => {
    if (w.account !== email) return true;
    if (threadId && w.threadId === threadId) return false;
    if (rfcMessageId && w.rfcMessageId === rfcMessageId) return false;
    return true;
  });
  const entry: PausedThreadWatch = {
    id: newWatchId(),
    account: email,
    ...(threadId ? { threadId } : null),
    ...(rfcMessageId ? { rfcMessageId } : null),
    ...(subject ? { subject } : null),
    ...(to?.length ? { to } : null),
    addedAt: now,
    expiresAt,
  };
  writeAll([entry, ...filtered]);
  return entry;
}

/** Stop watching `(account, threadId)`. */
export function unwatchThreadWhilePaused(account: string, threadId: string): void {
  const email = normEmail(account);
  const id = threadId.trim();
  if (!email || !id) return;
  const current = readRaw();
  const next = current.filter((w) => !(w.account === email && w.threadId === id));
  if (next.length !== current.length) writeAll(next);
}

/**
 * Record when a watched thread was archived so already-seen replies do not
 * pull it back into the paused inbox on the next check. Keeps the watch active.
 */
export function noteWatchedThreadArchived(
  account: string,
  threadId: string,
  archivedAtMs?: number
): void {
  const email = normEmail(account);
  const id = threadId.trim();
  if (!email || !id) return;
  const current = readRaw();
  let changed = false;
  const at = Math.max(
    Date.now(),
    typeof archivedAtMs === "number" && Number.isFinite(archivedAtMs) ? archivedAtMs : 0
  );
  const next = current.map((w) => {
    if (w.account === email && w.threadId === id) {
      changed = true;
      return { ...w, archivedAt: Math.max(w.archivedAt ?? 0, at) };
    }
    return w;
  });
  if (changed) writeAll(next);
}

/** Toggle watch on `(account, threadId)`. Returns the new watched state. */
export function toggleThreadWatchWhilePaused(
  account: string,
  threadId: string,
  now = Date.now()
): boolean {
  if (isThreadWatchedWhilePaused(account, threadId, now)) {
    unwatchThreadWhilePaused(account, threadId);
    return false;
  }
  watchThreadWhilePaused({ account, threadId, now });
  return true;
}

/** Upgrade a pending watch (matched by id) once its server threadId is known. */
export function resolvePendingWatch(watchId: string, threadId: string): void {
  const tid = threadId.trim();
  if (!watchId || !tid) return;
  const current = readRaw();
  const target = current.find((w) => w.id === watchId);
  if (!target) return;
  const next = current
    .filter((w) => w.id === watchId || !(w.account === target.account && w.threadId === tid))
    .map((w) => (w.id === watchId ? { ...w, threadId: tid } : w));
  writeAll(next);
}

/** Drop every watch of a removed mailbox. */
export function unwatchAccount(account: string): void {
  const email = normEmail(account);
  const current = readRaw();
  const next = current.filter((w) => w.account !== email);
  if (next.length !== current.length) writeAll(next);
}

/**
 * True when this mailbox is paused now or has a pause schedule configured.
 *
 * Mailboxes without any pause schedule or active pause do not show the
 * per-thread pause override controls, keeping the interface quiet for people
 * who do not pause new mail.
 */
export function accountHasPauseControl(
  pauseState: MailPauseState,
  account: string,
  now = new Date()
): boolean {
  const email = normEmail(account);
  if (!email) return false;
  if (mailPauseVerdictForAccount(pauseState, email, now).paused) return true;
  if (quietHoursForAccount(pauseState, email).length > 0) return true;
  if (pauseState.pausedUntil && pauseState.pausedUntil > now.getTime()) return true;
  const row = accountPauseRow(pauseState, email);
  if (row?.pausedUntil && row.pausedUntil > now.getTime()) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Person and group watches (from People / Stacks view)
// ---------------------------------------------------------------------------

export type PausedPersonWatch = {
  /** Stable identifier for this watch entry. */
  id: string;
  /** Stable PersonRow key (e.g. counterpart email, person:id, or group:a,b). */
  key: string;
  /** Display name for confirmations and labels. */
  name: string;
  /** True when watching an exact group of people rather than one person. */
  isGroup: boolean;
  /** Sorted, unique, lowercase external email addresses for this person or group. */
  emails: string[];
  /** Epoch ms when the watch was added or renewed. */
  addedAt: number;
  /** Epoch ms when the watch expires automatically. */
  expiresAt: number;
};

export type PausedPersonTarget = {
  key: string;
  name: string;
  isGroup: boolean;
  emails: string[];
  accounts: string[];
};

function normEmails(emails: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of emails) {
    const clean = normalizeEmail(raw);
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

function parsePersonEntry(raw: unknown): PausedPersonWatch | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === "string" ? r.key.trim() : "";
  if (!key) return null;
  const emails = Array.isArray(r.emails)
    ? normEmails(r.emails.filter((e): e is string => typeof e === "string"))
    : [];
  if (!emails.length) return null;
  const isGroup = Boolean(r.isGroup);
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : emails[0];
  const addedAt = typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : Date.now();
  const expiresAt =
    typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt)
      ? r.expiresAt
      : addedAt + WATCH_TTL_MS;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : newWatchId();
  return { id, key, name, isGroup, emails, addedAt, expiresAt };
}

function readPeopleRaw(): PausedPersonWatch[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PEOPLE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PausedPersonWatch[] = [];
    for (const item of parsed) {
      const entry = parsePersonEntry(item);
      if (entry) out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function writePeopleAll(entries: PausedPersonWatch[]): void {
  cachedPeople = entries.slice().sort((a, b) => b.addedAt - a.addedAt);
  try {
    window.localStorage.setItem(PEOPLE_STORAGE_KEY, JSON.stringify(cachedPeople));
  } catch {
    /* quota / private mode */
  }
  notifyPeople();
}

/** Active person and group watches, newest first. Prunes expired entries lazily. */
export function listPausedPersonWatches(now = Date.now()): PausedPersonWatch[] {
  hookStorage();
  if (cachedPeople) {
    if (cachedPeople.every((w) => w.expiresAt > now)) return cachedPeople;
    const pruned = cachedPeople.filter((w) => w.expiresAt > now);
    writePeopleAll(pruned);
    return cachedPeople;
  }
  const raw = readPeopleRaw();
  const active = raw.filter((w) => w.expiresAt > now).sort((a, b) => b.addedAt - a.addedAt);
  if (active.length !== raw.length) {
    writePeopleAll(active);
  } else {
    cachedPeople = active;
  }
  return cachedPeople ?? active;
}

export function subscribePausedPersonWatches(onChange: () => void): () => void {
  hookStorage();
  peopleListeners.add(onChange);
  return () => {
    peopleListeners.delete(onChange);
  };
}

/** True when a PersonRow key is currently allowed through pauses. */
export function isPersonWatchedWhilePaused(key: string, now = Date.now()): boolean {
  const clean = key.trim();
  if (!clean) return false;
  return listPausedPersonWatches(now).some((w) => w.key === clean);
}

/** Add or renew a watch on a person or exact group of people. */
export function watchPersonWhilePaused(input: {
  key: string;
  name: string;
  isGroup: boolean;
  emails: readonly string[];
  now?: number;
  ttlMs?: number;
}): PausedPersonWatch | null {
  const key = input.key.trim();
  const emails = normEmails(input.emails);
  if (!key || !emails.length) return null;
  const now = input.now ?? Date.now();
  const expiresAt = now + (input.ttlMs ?? WATCH_TTL_MS);
  const current = readPeopleRaw().filter((w) => w.expiresAt > now && w.key !== key);
  const entry: PausedPersonWatch = {
    id: newWatchId(),
    key,
    name: input.name.trim() || emails[0],
    isGroup: input.isGroup,
    emails,
    addedAt: now,
    expiresAt,
  };
  writePeopleAll([entry, ...current]);
  return entry;
}

/** Stop watching a person or group by its PersonRow key. */
export function unwatchPersonWhilePaused(key: string): void {
  const clean = key.trim();
  if (!clean) return;
  const current = readPeopleRaw();
  const next = current.filter((w) => w.key !== clean);
  if (next.length !== current.length) writePeopleAll(next);
}

/** Toggle a person or group watch. Returns the new watched state. */
export function togglePersonWatchWhilePaused(input: {
  key: string;
  name: string;
  isGroup: boolean;
  emails: readonly string[];
  now?: number;
  ttlMs?: number;
}): boolean {
  if (isPersonWatchedWhilePaused(input.key, input.now)) {
    unwatchPersonWhilePaused(input.key);
    return false;
  }
  return watchPersonWhilePaused(input) != null;
}

/** Build the watch target for a PersonRow (addresses and mailboxes involved). */
export function personRowWatchTarget(
  row: Pick<PersonRow, "key" | "name" | "isGroup" | "email" | "people" | "threads">
): PausedPersonTarget {
  const emailList: string[] = [];
  for (const p of row.people) if (p.email) emailList.push(p.email);
  if (row.email) emailList.push(row.email);
  if (!emailList.length && row.threads[0]) {
    for (const p of threadPeople(row.threads[0]).externals) {
      if (p.email) emailList.push(p.email);
    }
  }
  const accounts = normEmails(row.threads.map((th) => th.account));
  return {
    key: row.key,
    name: row.name,
    isGroup: row.isGroup,
    emails: normEmails(emailList),
    accounts,
  };
}

/**
 * True when a thread's external participants match one person or group watch.
 *
 * - Group watch: the thread's external participant set equals `watch.emails`.
 * - Single-person watch: either every external participant belongs to the
 *   person (1:1 thread), or the latest external sender is that person.
 */
export function matchesPersonWatchParticipants(
  watch: Pick<PausedPersonWatch, "isGroup" | "emails">,
  input: { externals: readonly string[]; latestExternalFrom?: string }
): boolean {
  const ext = normEmails(input.externals);
  if (watch.isGroup) {
    return (
      ext.length === watch.emails.length &&
      ext.every((email, index) => email === watch.emails[index])
    );
  }
  const watched = new Set(watch.emails);
  if (ext.length > 0 && ext.every((email) => watched.has(email))) return true;
  if (input.latestExternalFrom && watched.has(normalizeEmail(input.latestExternalFrom))) {
    return true;
  }
  return false;
}

/** True when a single-person watch covers this sender address directly. */
export function isSenderWatchedBySinglePerson(
  fromEmail: string,
  now = Date.now()
): boolean {
  const sender = normalizeEmail(fromEmail);
  if (!sender) return false;
  const watches = listPausedPersonWatches(now);
  return watches.some((w) => !w.isGroup && w.emails.includes(sender));
}

/** Find the first active person or group watch matching a list thread summary. */
export function findMatchingPersonWatchForSummary(
  summary: MailThreadSummary,
  now = Date.now()
): PausedPersonWatch | null {
  const watches = listPausedPersonWatches(now);
  if (!watches.length) return null;
  const { externals } = threadPeople(summary);
  const extEmails = externals.map((p) => p.email);
  const account = normalizeEmail(summary.account);
  const from = normalizeEmail(summary.fromEmail);
  const latestExternalFrom =
    from && from !== account && !isOwnPersonalAddress(from) ? from : undefined;
  return (
    watches.find((w) =>
      matchesPersonWatchParticipants(w, { externals: extEmails, latestExternalFrom })
    ) ?? null
  );
}

/** True when any active person or group watch covers this list summary. */
export function isThreadSummaryWatchedByPerson(
  summary: MailThreadSummary,
  now = Date.now()
): boolean {
  return findMatchingPersonWatchForSummary(summary, now) != null;
}

function externalAddressesFromMessages(
  account: string,
  messages: readonly {
    fromEmail: string;
    toEmails: readonly string[];
    ccEmails?: readonly string[];
  }[]
): { externals: string[]; latestExternalFrom?: string } {
  const ownAccount = normalizeEmail(account);
  const externals = new Set<string>();
  let latestExternalFrom: string | undefined;
  const addIfExternal = (raw: string) => {
    const email = normalizeEmail(raw);
    if (!email || email === ownAccount || isOwnPersonalAddress(email)) return;
    externals.add(email);
  };
  for (const m of messages) {
    const from = normalizeEmail(m.fromEmail);
    if (from && from !== ownAccount && !isOwnPersonalAddress(from)) {
      externals.add(from);
      latestExternalFrom = from;
    }
    for (const addr of m.toEmails) addIfExternal(addr);
    for (const addr of m.ccEmails ?? []) addIfExternal(addr);
  }
  return { externals: [...externals].sort(), latestExternalFrom };
}

/** Find the first active person or group watch matching an open thread detail. */
export function findMatchingPersonWatchForDetail(
  detail: MailThreadDetail,
  now = Date.now()
): PausedPersonWatch | null {
  const watches = listPausedPersonWatches(now);
  if (!watches.length) return null;
  const { externals, latestExternalFrom } = externalAddressesFromMessages(
    detail.account,
    detail.messages
  );
  return (
    watches.find((w) =>
      matchesPersonWatchParticipants(w, { externals, latestExternalFrom })
    ) ?? null
  );
}

/** True when any active person or group watch covers this thread detail. */
export function isThreadDetailWatchedByPerson(
  detail: MailThreadDetail,
  now = Date.now()
): boolean {
  return findMatchingPersonWatchForDetail(detail, now) != null;
}

/** True when a thread detail's full external participant set matches a person or group watch. */
export function isThreadExternalsWatchedByPerson(
  detail: MailThreadDetail,
  now = Date.now()
): boolean {
  const watches = listPausedPersonWatches(now);
  if (!watches.length) return false;
  const { externals } = externalAddressesFromMessages(detail.account, detail.messages);
  return watches.some((w) => matchesPersonWatchParticipants(w, { externals }));
}

/** True when a thread's full external participant set matches a person or group watch. */
export function isStoredThreadWatchedByPerson(
  account: string,
  rows: readonly {
    fromEmail: string;
    to: readonly { email: string }[];
    cc: readonly { email: string }[];
  }[],
  now = Date.now()
): boolean {
  const watches = listPausedPersonWatches(now);
  if (!watches.length) return false;
  const { externals } = externalAddressesFromMessages(
    account,
    rows.map((r) => ({
      fromEmail: r.fromEmail,
      toEmails: r.to.map((a) => a.email),
      ccEmails: r.cc.map((a) => a.email),
    }))
  );
  return watches.some((w) => matchesPersonWatchParticipants(w, { externals }));
}

/** Build a `from:` search query covering every address on a person or group watch. */
export function personWatchSearchQuery(watch: Pick<PausedPersonWatch, "emails">): string {
  return watch.emails.map((email) => `from:${email}`).join(" OR ");
}
