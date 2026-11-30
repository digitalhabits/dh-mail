/**
 * Persistent SQLite outbox workers for Exchange (EWS) and Outlook (Graph).
 *
 * Gmail already sends through the Rust SQLite outbox (`outbox.rs`,
 * `sync/flush.rs`). This module brings the same offline resilience to
 * Exchange and Outlook:
 *
 * - Every send is written to SQLite before touching the network, with a
 *   stable RFC Message-ID (Exchange) or client send token (Outlook).
 * - If the laptop closes mid-upload or loses Wi-Fi, the row stays on disk
 *   and stays visible as a dashed bubble in the thread and in Outbox.
 * - When connectivity returns (online event, focus, or next sync pass), the
 *   worker checks Sent Items first for any `unconfirmed` send whose answer
 *   was lost mid-flight. If the server already has it, the row is marked
 *   sent with zero duplicate; if absent, it retries automatically.
 */

import "server-only";

import { utf8ToBase64 } from "@/lib/base64";
import { discardExchangeDraft, discardOwnDraftCopiesInThread } from "@/lib/mail/exchange-drafts";
import {
  exchangeErrorCode,
  findExchangeSentByMessageId,
  invoke as exchangeInvoke,
} from "@/lib/mail/exchange-native";
import { isSignInRefusal, isTransient } from "@/lib/mail/exchange-queue";
import { invalidateInboxCache } from "@/lib/mail/inbox-cache";
import { discardOutlookDraft } from "@/lib/mail/inbox-drafts";
import { notifySyncChanged } from "@/lib/mail/local-store";
import { outlookAccessTokenFor, sendOutlookMailMessage } from "@/lib/mail/outlook-inbox";
import { notifyScheduledChanged } from "@/lib/mail/scheduled-events";
import { tauriInvoke } from "@/lib/mail/store/tauri";
import { findOutlookSentByClientId } from "@/lib/outlook/send";

export type OutboxAttachmentSummary = {
  filename: string;
  mimeType: string;
  size: number;
};

type DueOutboxRow = {
  id: number;
  account: string;
  threadId?: string | null;
  recipients: string[];
  subject: string;
  to: string[];
  sendAt: number;
  attempts: number;
  lastError?: string | null;
  draftMessageId?: string | null;
  provider?: string | null;
  rfcMessageId?: string | null;
  unconfirmed?: boolean;
  raw: string;
};

export type OutlookOutboxPayload = {
  account: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  html?: string;
  includeSignature?: boolean;
  signatureHtml?: string;
  threadId?: string;
  attachments?: {
    filename: string;
    mimeType: string;
    contentBase64: string;
    contentId?: string;
  }[];
  appendixHtml?: string;
  clientSendId?: string;
};

/** True when a shell or test mock does not implement a new Tauri command. */
export function isMissingTauriCommand(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /command .+ not found|no such command/i.test(msg);
}

/** Extract Bcc addresses from the top header block of a MIME message. */
export function extractBccFromMime(raw: string): string[] {
  const sep = raw.indexOf("\r\n\r\n");
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  const unfolded = head.replace(/\r\n[ \t]+/g, " ");
  const out: string[] = [];
  for (const line of unfolded.split("\r\n")) {
    if (!/^bcc:/i.test(line)) continue;
    const value = line.slice(4);
    for (const part of value.split(",")) {
      const match = part.match(/<([^>]+)>/);
      const addr = (match ? match[1] : part).trim();
      if (addr && addr.includes("@")) out.push(addr);
    }
  }
  return out;
}

/** Classify an Exchange send error for retry and Sent-check behavior. */
export function classifyExchangeSendError(err: unknown): {
  kind: "transient" | "permanent";
  unconfirmed: boolean;
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (isSignInRefusal(message)) return { kind: "permanent", unconfirmed: false, message };
  const code = exchangeErrorCode(message);
  if (code === "ews:busy") return { kind: "transient", unconfirmed: false, message };
  if (code === "ews:network") {
    const neverConnected =
      message.includes("connect:") ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    return { kind: "transient", unconfirmed: !neverConnected, message };
  }
  if (code === "ews:http") {
    const status = Number(message.match(/HTTP (\d{3})/)?.[1] ?? 0);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return { kind: "permanent", unconfirmed: false, message };
    }
    return { kind: "transient", unconfirmed: status >= 500 || status === 408, message };
  }
  if (isTransient(message)) return { kind: "transient", unconfirmed: true, message };
  return { kind: "permanent", unconfirmed: false, message };
}

/** Classify an Outlook Graph send error for retry and Sent-check behavior. */
export function classifyOutlookSendError(err: unknown): {
  kind: "transient" | "permanent";
  unconfirmed: boolean;
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  const status = (err as Error & { status?: number })?.status;
  if (status === 429 || status === 503) {
    return { kind: "transient", unconfirmed: false, message };
  }
  if (status === 504 || status === 500 || status === 502 || status === 408) {
    return { kind: "transient", unconfirmed: true, message };
  }
  if (typeof status === "number" && status >= 400 && status < 500) {
    return { kind: "permanent", unconfirmed: false, message };
  }
  // No HTTP status: network drop, offline, or aborted fetch.
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return { kind: "transient", unconfirmed: !offline, message };
}

/** Compute attachment summaries (excluding inline cid: images) for outbox display. */
export function attachmentSummaries(
  attachments?: { filename: string; mimeType: string; contentBase64: string; contentId?: string }[]
): OutboxAttachmentSummary[] {
  if (!attachments?.length) return [];
  return attachments
    .filter((a) => !a.contentId)
    .map((a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      size: Math.floor((a.contentBase64.replace(/\s+/g, "").length * 3) / 4),
    }));
}

/** Enqueue a message into the persistent SQLite outbox. Returns the row id, or null if unsupported. */
export async function tryEnqueueProviderOutbox(input: {
  account: string;
  provider: "exchange" | "outlook";
  threadId?: string;
  recipients: string[];
  raw: string;
  subject: string;
  to: string[];
  draftMessageId?: string;
  rfcMessageId: string;
  attachments?: OutboxAttachmentSummary[];
  bodyText?: string;
  bodyHtml?: string;
}): Promise<number | null> {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  try {
    const id = (await invoke("mail_sync_send", {
      account: input.account,
      threadId: input.threadId ?? null,
      recipients: input.recipients,
      raw: input.raw,
      subject: input.subject,
      to: input.to,
      sendAt: null,
      draftMessageId: input.draftMessageId ?? null,
      provider: input.provider,
      rfcMessageId: input.rfcMessageId,
      attachments: input.attachments?.length ? input.attachments : null,
      bodyText: input.bodyText ?? null,
      bodyHtml: input.bodyHtml ?? null,
    })) as number;
    notePendingOutbox(input.provider, input.account);
    notifyScheduledChanged();
    return id;
  } catch (err) {
    if (isMissingTauriCommand(err)) return null;
    throw err;
  }
}

// Wake callbacks registered by exchange-sync.ts and outlook-sync.ts (avoids circular imports).
type WakeFn = (account: string) => void;
let wakeExchangeSent: WakeFn | null = null;
let wakeOutlookSent: WakeFn | null = null;

export function registerExchangeOutboxWake(fn: WakeFn): void {
  wakeExchangeSent = fn;
}

export function registerOutlookOutboxWake(fn: WakeFn): void {
  wakeOutlookSent = fn;
}

const activeFlushes = new Map<string, Promise<number>>();
const pendingOutboxKeys = new Set<string>();

/** True when this process has enqueued or retried an outbox item for this mailbox. */
export function hasPendingOutbox(provider: "exchange" | "outlook", account: string): boolean {
  return pendingOutboxKeys.has(`${provider}:${account.trim().toLowerCase()}`);
}

export function notePendingOutbox(provider: "exchange" | "outlook", account: string): void {
  pendingOutboxKeys.add(`${provider}:${account.trim().toLowerCase()}`);
}

/** Flush due Exchange outbox rows for one mailbox. Returns count sent/confirmed. */
export function flushExchangeOutbox(account: string): Promise<number> {
  const email = account.trim().toLowerCase();
  const key = `exchange:${email}`;
  const existing = activeFlushes.get(key);
  if (existing) return existing;
  const run = runExchangeFlush(email).finally(() => {
    if (activeFlushes.get(key) === run) activeFlushes.delete(key);
  });
  activeFlushes.set(key, run);
  return run;
}

async function runExchangeFlush(email: string): Promise<number> {
  const invoke = tauriInvoke();
  if (!invoke) return 0;
  let due: DueOutboxRow[];
  try {
    due = (await invoke("mail_outbox_take_due", { account: email, provider: "exchange" })) as DueOutboxRow[];
  } catch (err) {
    if (isMissingTauriCommand(err)) return 0;
    console.warn(`[mail-outbox] ${email}: could not read Exchange outbox:`, err);
    return 0;
  }
  if (!Array.isArray(due) || !due.length) {
    pendingOutboxKeys.delete(`exchange:${email}`);
    return 0;
  }

  let sent = 0;
  let remaining = false;
  for (const row of due) {
    // If a prior attempt dropped mid-flight, check Sent Items first.
    if (row.unconfirmed && row.rfcMessageId) {
      try {
        const existingId = await findExchangeSentByMessageId(email, row.rfcMessageId);
        if (existingId) {
          await finishExchangeOutboxRow(invoke, email, row);
          sent += 1;
          continue;
        }
        await invoke("mail_outbox_clear_unconfirmed", { account: email, id: row.id });
      } catch (err) {
        const classified = classifyExchangeSendError(err);
        if (classified.kind === "transient") {
          await invoke("mail_outbox_unreachable", {
            account: email,
            id: row.id,
            error: classified.message,
            unconfirmed: true,
          }).catch(() => undefined);
          notifyScheduledChanged();
          remaining = true;
          break;
        }
        // If Sent check itself hit a permanent fault (e.g. bad password), keep unconfirmed and stop.
        await invoke("mail_outbox_unreachable", {
          account: email,
          id: row.id,
          error: classified.message,
          unconfirmed: true,
        }).catch(() => undefined);
        notifyScheduledChanged();
        remaining = true;
        break;
      }
    }

    const bcc = extractBccFromMime(row.raw);
    try {
      await exchangeInvoke("mail_ews_send", {
        account: email,
        mime: utf8ToBase64(row.raw),
        bcc,
      });
      await finishExchangeOutboxRow(invoke, email, row);
      sent += 1;
    } catch (err) {
      const classified = classifyExchangeSendError(err);
      if (classified.kind === "transient") {
        await invoke("mail_outbox_unreachable", {
          account: email,
          id: row.id,
          error: classified.message,
          unconfirmed: classified.unconfirmed,
        }).catch(() => undefined);
        notifyScheduledChanged();
        remaining = true;
        break;
      }
      await invoke("mail_outbox_failed", {
        account: email,
        id: row.id,
        subject: row.subject,
        error: classified.message,
        permanent: true,
      }).catch(() => undefined);
      notifyScheduledChanged();
    }
  }
  if (remaining) pendingOutboxKeys.add(`exchange:${email}`);
  else pendingOutboxKeys.delete(`exchange:${email}`);
  return sent;
}

async function finishExchangeOutboxRow(
  invoke: NonNullable<ReturnType<typeof tauriInvoke>>,
  email: string,
  row: DueOutboxRow
): Promise<void> {
  await invoke("mail_outbox_record_sent", {
    account: email,
    id: row.id,
    threadId: row.threadId ?? null,
    rfcMessageId: row.rfcMessageId ?? null,
  });
  if (row.draftMessageId) {
    await discardExchangeDraft(email, row.draftMessageId, true).catch(() => undefined);
  }
  if (row.threadId) {
    await discardOwnDraftCopiesInThread(email, row.threadId, row.draftMessageId ?? undefined).catch(() => undefined);
  }
  invalidateInboxCache();
  notifyScheduledChanged();
  notifySyncChanged(email);
  wakeExchangeSent?.(email);
}

/** Flush due Outlook outbox rows for one mailbox. Returns count sent/confirmed. */
export function flushOutlookOutbox(account: string): Promise<number> {
  const email = account.trim().toLowerCase();
  const key = `outlook:${email}`;
  const existing = activeFlushes.get(key);
  if (existing) return existing;
  const run = runOutlookFlush(email).finally(() => {
    if (activeFlushes.get(key) === run) activeFlushes.delete(key);
  });
  activeFlushes.set(key, run);
  return run;
}

async function runOutlookFlush(email: string): Promise<number> {
  const invoke = tauriInvoke();
  if (!invoke) return 0;
  let due: DueOutboxRow[];
  try {
    due = (await invoke("mail_outbox_take_due", { account: email, provider: "outlook" })) as DueOutboxRow[];
  } catch (err) {
    if (isMissingTauriCommand(err)) return 0;
    console.warn(`[mail-outbox] ${email}: could not read Outlook outbox:`, err);
    return 0;
  }
  if (!Array.isArray(due) || !due.length) {
    pendingOutboxKeys.delete(`outlook:${email}`);
    return 0;
  }

  let sent = 0;
  let remaining = false;
  for (const row of due) {
    if (row.unconfirmed && row.rfcMessageId) {
      try {
        const token = await outlookAccessTokenFor(email);
        const existingId = await findOutlookSentByClientId(token, row.rfcMessageId);
        if (existingId) {
          await finishOutlookOutboxRow(invoke, email, row);
          sent += 1;
          continue;
        }
        await invoke("mail_outbox_clear_unconfirmed", { account: email, id: row.id });
      } catch (err) {
        const classified = classifyOutlookSendError(err);
        await invoke("mail_outbox_unreachable", {
          account: email,
          id: row.id,
          error: classified.message,
          unconfirmed: true,
        }).catch(() => undefined);
        notifyScheduledChanged();
        remaining = true;
        break;
      }
    }

    let payload: OutlookOutboxPayload;
    try {
      payload = JSON.parse(row.raw) as OutlookOutboxPayload;
    } catch (err) {
      await invoke("mail_outbox_failed", {
        account: email,
        id: row.id,
        subject: row.subject,
        error: err instanceof Error ? err.message : "Stored outbox payload is invalid.",
        permanent: true,
      }).catch(() => undefined);
      notifyScheduledChanged();
      continue;
    }

    try {
      await sendOutlookMailMessage({
        ...payload,
        clientSendId: row.rfcMessageId ?? payload.clientSendId,
      });
      await finishOutlookOutboxRow(invoke, email, row);
      sent += 1;
    } catch (err) {
      const classified = classifyOutlookSendError(err);
      if (classified.kind === "transient") {
        await invoke("mail_outbox_unreachable", {
          account: email,
          id: row.id,
          error: classified.message,
          unconfirmed: classified.unconfirmed,
        }).catch(() => undefined);
        notifyScheduledChanged();
        remaining = true;
        break;
      }
      await invoke("mail_outbox_failed", {
        account: email,
        id: row.id,
        subject: row.subject,
        error: classified.message,
        permanent: true,
      }).catch(() => undefined);
      notifyScheduledChanged();
    }
  }
  if (remaining) pendingOutboxKeys.add(`outlook:${email}`);
  else pendingOutboxKeys.delete(`outlook:${email}`);
  return sent;
}

async function finishOutlookOutboxRow(
  invoke: NonNullable<ReturnType<typeof tauriInvoke>>,
  email: string,
  row: DueOutboxRow
): Promise<void> {
  await invoke("mail_outbox_record_sent", {
    account: email,
    id: row.id,
    threadId: row.threadId ?? null,
    rfcMessageId: row.rfcMessageId ?? null,
  });
  if (row.draftMessageId) {
    await discardOutlookDraft(email, row.draftMessageId).catch(() => undefined);
  }
  invalidateInboxCache();
  notifyScheduledChanged();
  notifySyncChanged(email);
  wakeOutlookSent?.(email);
}

// Re-flush all registered workers immediately when network returns.
const onlineListeners = new Map<string, () => void>();
let onlineBound = false;

function handleOnline(): void {
  for (const fn of onlineListeners.values()) {
    try {
      fn();
    } catch {
      /* best-effort wake */
    }
  }
}

export function registerOnlineOutboxWake(key: string, fn: () => void): () => void {
  onlineListeners.set(key, fn);
  if (!onlineBound && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    onlineBound = true;
    window.addEventListener("online", handleOnline);
  }
  return () => {
    onlineListeners.delete(key);
  };
}
