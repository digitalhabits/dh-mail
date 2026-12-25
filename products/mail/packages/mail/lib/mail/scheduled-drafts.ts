/**
 * Send later for Gmail (API) and Exchange: the message waits as a draft on
 * the server, and this computer sends that draft at its time.
 *
 * See docs/mail-send-later.md. The schedule — which draft, and when — is
 * kept in the local store (`scheduled_sends.rs`), which claims a row before
 * it is sent. Sending a draft takes it out of Drafts, so a second try finds
 * no draft and sends nothing: a message goes once, or not at all. If the app
 * never runs again, the message is still a draft, on every device.
 *
 * Only the main window runs the sender (`startScheduledSender`).
 */

import { utf8ToBase64 } from "@/lib/base64";
import { createGmailDraft, deleteGmailDraft, sendGmailDraft } from "@/lib/gmail/api";
import { mailSay, currentMailLocale } from "@/lib/mail/i18n-strings";
import { accessTokenFor } from "@/lib/mail/mail-gmail-token";
import { tauriInvoke } from "@/lib/mail/store/tauri";
import type { MailScheduledMessage } from "@/lib/mail/types";

export type DraftProvider = "gmail" | "exchange";

/** A row of the list's ids, so the list's actions know it is one of these. */
const ID_PREFIX = "draft:";

/** How often the sender looks for a message whose time has come. */
const LOOK_EVERY_MS = 30_000;

/** The row the store answers (`scheduled_sends.rs`, `row_json`). */
type Row = {
  id: number;
  account: string;
  provider: DraftProvider;
  draftId: string;
  threadId?: string | null;
  subject: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  bodyText?: string;
  bodyHtml?: string | null;
  sendAt: number;
  status: "waiting" | "sending" | "late" | "refused";
  lastError?: string | null;
};

/** What a failed send means. See `SendFailure` in scheduled_sends.rs. */
export type SendFailure = "gone" | "retry" | "refused";

function invokeOrThrow() {
  const invoke = tauriInvoke();
  if (!invoke) throw new Error(mailSay("sendLaterNeedsApp"));
  return invoke;
}

/** True when this app can send later from a draft. */
export function canScheduleFromDraft(): boolean {
  return Boolean(tauriInvoke());
}

/**
 * Save the message as a draft on the server, and schedule that draft.
 *
 * `raw` is the whole message as it will be sent (the same MIME a send
 * builds). A schedule that cannot be written takes its draft away again, so
 * nothing is left that the person did not ask for.
 */
export async function scheduleAsDraft(input: {
  account: string;
  provider: DraftProvider;
  raw: string;
  bcc: string[];
  threadId?: string;
  subject: string;
  to: string[];
  cc: string[];
  bodyText: string;
  bodyHtml?: string;
  /** ISO time. */
  sendAt: string;
}): Promise<void> {
  const invoke = invokeOrThrow();
  const account = input.account.trim().toLowerCase();
  const sendAt = Date.parse(input.sendAt);
  if (!Number.isFinite(sendAt) || sendAt <= Date.now()) throw new Error(mailSay("sendLaterTimePassed"));

  let draftId: string;
  if (input.provider === "gmail") {
    const draft = await createGmailDraft(await accessTokenFor(account), input.raw, input.threadId);
    draftId = draft.id;
  } else {
    const saved = (await invoke("mail_ews_save_draft", {
      account,
      mime: utf8ToBase64(input.raw),
      bcc: input.bcc,
      replaces: null,
    })) as { itemId: string };
    draftId = saved.itemId;
  }

  try {
    await invoke("mail_scheduled_add", {
      account,
      message: {
        provider: input.provider,
        draftId,
        threadId: input.threadId ?? null,
        subject: input.subject,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        bodyText: input.bodyText,
        bodyHtml: input.bodyHtml ?? null,
        sendAt,
      },
    });
  } catch (err) {
    await deleteDraft(account, input.provider, draftId).catch(() => undefined);
    throw err;
  }
}

async function deleteDraft(account: string, provider: DraftProvider, draftId: string): Promise<void> {
  if (provider === "gmail") {
    await deleteGmailDraft(await accessTokenFor(account), draftId);
    return;
  }
  await invokeOrThrow()("mail_ews_delete_draft", { account, itemId: draftId, discard: true });
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export function isScheduledDraftId(id: string): boolean {
  return id.startsWith(ID_PREFIX);
}

function rowIdOf(id: string): number {
  return Number(id.slice(ID_PREFIX.length));
}

function timeOf(ms: number): string {
  return new Date(ms).toLocaleString(currentMailLocale(), {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The scheduled drafts, as the list's held rows. A late row and a refused
 * one are "failed": the list shows them as Not sent, with Try again (send
 * now) and Cancel, which is the question the late rule asks.
 */
export function toScheduledMessage(row: Row): MailScheduledMessage {
  const status = row.status === "late" || row.status === "refused" ? "failed" : row.status;
  const error =
    row.status === "late"
      ? mailSay("scheduledWasDue", { time: timeOf(row.sendAt) })
      : row.status === "refused"
        ? (row.lastError ?? undefined)
        : undefined;
  const to = row.to ?? [];
  return {
    id: `${ID_PREFIX}${row.id}`,
    sendAt: new Date(row.sendAt).toISOString(),
    account: row.account,
    threadId: row.threadId ?? "",
    toName: to[0] ?? "",
    subject: row.subject,
    bodyText: row.bodyText ?? "",
    ...(row.bodyHtml ? { bodyHtml: row.bodyHtml } : null),
    to,
    cc: row.cc ?? [],
    ...(row.bcc?.length ? { bcc: row.bcc } : null),
    status,
    reschedulable: true,
    ...(row.status === "late" ? { missed: true } : null),
    ...(error ? { error } : null),
  };
}

/** One mailbox's scheduled drafts, or one thread's. */
export async function listScheduledDrafts(account: string, threadId?: string): Promise<MailScheduledMessage[]> {
  const invoke = tauriInvoke();
  if (!invoke) return [];
  const rows = (await invoke("mail_scheduled_list", { account })) as Row[] | null;
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => !threadId || row.threadId === threadId)
    .map(toScheduledMessage);
}

/** The schedule of one message, or null when it was sent or cancelled. */
export async function scheduledDraftRow(
  account: string,
  id: string
): Promise<{ provider: DraftProvider; draftId: string } | null> {
  const rows = ((await invokeOrThrow()("mail_scheduled_list", { account })) as Row[] | null) ?? [];
  return rows.find((row) => row.id === rowIdOf(id)) ?? null;
}

/** The drafts that this computer sends later, and that still wait. A late one is an ordinary draft. */
export async function draftsWaitingToGo(account: string): Promise<{ draftId: string; threadId: string | null }[]> {
  const invoke = tauriInvoke();
  if (!invoke) return [];
  const rows = (await invoke("mail_scheduled_list", { account: account.trim().toLowerCase() })) as Row[] | null;
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row.status === "waiting" || row.status === "sending")
    .map((row) => ({ draftId: row.draftId, threadId: row.threadId ?? null }));
}

/**
 * Cancel a message waiting for its time: the schedule goes, and so does
 * its draft — as a cancel of an Outlook message does. Edit is a cancel that
 * opens the words in the composer first, so nothing is lost.
 *
 * A late or refused message keeps its draft: dismissing "it was due at
 * 09:00" is Keep as draft (docs/mail-send-later.md, 4.5), and the person
 * finds it in Drafts.
 */
export async function cancelScheduledDraft(account: string, id: string): Promise<void> {
  const invoke = invokeOrThrow();
  const email = account.trim().toLowerCase();
  const row = (await invoke("mail_scheduled_cancel", { account: email, id: rowIdOf(id) })) as Row | null;
  if (!row || row.status === "late" || row.status === "refused") return;
  await deleteDraft(email, row.provider, row.draftId).catch((err) => {
    // The schedule is gone, so it will not be sent; the draft stays in
    // Drafts, which is safe.
    console.warn("[mail] a cancelled scheduled draft could not be deleted:", err);
  });
}

/** Unschedule: the schedule goes, and the draft stays in Drafts with no time. */
export async function unscheduleScheduledDraft(account: string, id: string): Promise<void> {
  const invoke = invokeOrThrow();
  await invoke("mail_scheduled_cancel", { account: account.trim().toLowerCase(), id: rowIdOf(id) });
}

/**
 * Delete: the schedule goes, and the draft with it, also a late or refused
 * one. If the draft cannot be deleted, the reader is told. The schedule
 * is gone, so the message is never sent, and it stays in Drafts.
 */
export async function deleteScheduledDraft(account: string, id: string): Promise<void> {
  const invoke = invokeOrThrow();
  const email = account.trim().toLowerCase();
  const row = (await invoke("mail_scheduled_cancel", { account: email, id: rowIdOf(id) })) as Row | null;
  if (!row) return;
  await deleteDraft(email, row.provider, row.draftId);
}

/**
 * Take the schedule off a draft that is being sent by hand or discarded.
 *
 * A scheduled draft is an ordinary draft on the server, so it can be opened
 * and sent from Drafts or from its conversation, or discarded there. Its
 * schedule stayed, and at its time the draft was sent again (a KU tester,
 * 2026-11-26: sent at 07:48, and again at 08:00). Never throws: the send
 * at its time also checks that the draft is still in Drafts.
 */
export async function dropScheduleOfDraft(account: string, draftId: string): Promise<void> {
  const invoke = tauriInvoke();
  if (!invoke || !draftId) return;
  const email = account.trim().toLowerCase();
  try {
    const rows = ((await invoke("mail_scheduled_list", { account: email })) as Row[] | null) ?? [];
    for (const row of rows.filter((r) => r.draftId === draftId)) {
      await invoke("mail_scheduled_cancel", { account: email, id: row.id });
      console.info(`[mail] a scheduled draft was sent or discarded by hand; its schedule is taken off (${email})`);
    }
  } catch (err) {
    console.warn("[mail] could not take the schedule off a draft sent or discarded by hand:", err);
  }
}

/** Change the time. A late or refused one is given its chance again. */
export async function rescheduleScheduledDraft(account: string, id: string, sendAt: string): Promise<void> {
  const at = Date.parse(sendAt);
  if (!Number.isFinite(at) || at <= Date.now()) throw new Error(mailSay("sendLaterTimePassed"));
  await invokeOrThrow()("mail_scheduled_reschedule", { account: account.trim().toLowerCase(), id: rowIdOf(id), sendAt: at });
}

/** Send now: its time becomes now, and the sender goes at once. */
export async function sendScheduledDraftNow(account: string, id: string): Promise<void> {
  const invoke = invokeOrThrow();
  await invoke("mail_scheduled_send_now", { account: account.trim().toLowerCase(), id: rowIdOf(id) });
  await runScheduledSends();
}

// ---------------------------------------------------------------------------
// The sender
// ---------------------------------------------------------------------------

/** What a Gmail error means for a scheduled draft. */
export function gmailFailure(err: unknown): SendFailure {
  const status = (err as { status?: number } | null)?.status;
  if (status === 404) return "gone";
  // A message Gmail will not send: a bad address, a From no longer allowed.
  if (status === 400 || (status === 403 && !/rate|quota|limit/i.test(String((err as Error)?.message)))) {
    return "refused";
  }
  // Network, signed out (401), rate limits, Google's own trouble.
  return "retry";
}

/** What an Exchange error means. The Rust side has already answered "gone". */
export function exchangeFailure(err: unknown): SendFailure {
  const text = String((err as Error)?.message ?? err);
  // The server said no to this message. A refused password ("ews:refused")
  // is a sign-in to put right, not a message to give up on.
  if (text.startsWith("ews:fault") || text.includes("ews:invalid")) return "refused";
  return "retry";
}

async function sendOne(row: Row): Promise<"sent" | "gone"> {
  if (row.provider === "gmail") {
    try {
      await sendGmailDraft(await accessTokenFor(row.account), row.draftId);
      return "sent";
    } catch (err) {
      if (gmailFailure(err) === "gone") return "gone";
      throw err;
    }
  }
  const outcome = (await invokeOrThrow()("mail_ews_send_draft", { account: row.account, itemId: row.draftId })) as
    | "sent"
    | "gone";
  return outcome === "gone" ? "gone" : "sent";
}

let running: Promise<void> | null = null;

/**
 * Rows sent in this run of the app whose "sent" the store did not take.
 *
 * A send that went must not go again. If the store refuses to record it,
 * the row comes back as due on the next look. Gmail and Exchange take the
 * draft away when it is sent. So a second try finds it gone, and tells the
 * reader that a message they sent failed. If the draft is still there, it
 * goes twice. This keeps the id until the store takes it.
 */
const sentNotRecorded = new Set<number>();

/** Pauses between tries to record a send, in ms. */
const RECORD_PAUSES_MS = [250, 1000];

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Record a send that went: a few tries, then kept in memory for later. */
async function recordSent(invoke: Invoke, id: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await invoke("mail_scheduled_done", { id });
      sentNotRecorded.delete(id);
      return;
    } catch (err) {
      const pause = RECORD_PAUSES_MS[attempt];
      if (pause === undefined) {
        sentNotRecorded.add(id);
        console.warn(`[mail] a scheduled message was sent, but the store did not record it (row ${id}):`, err);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

/** Send one due row, and record what came of it. */
async function sendAndRecord(invoke: Invoke, row: Row): Promise<void> {
  let outcome: "sent" | "gone";
  try {
    outcome = await sendOne(row);
  } catch (err) {
    const failure = row.provider === "gmail" ? gmailFailure(err) : exchangeFailure(err);
    const error = String((err as Error)?.message ?? err).slice(0, 500);
    console.warn(`[mail] a scheduled send did not go (${failure}):`, error);
    await invoke("mail_scheduled_failed", { id: row.id, failure, error }).catch(() => undefined);
    return;
  }
  // Past this point the message went (or was gone already). A failure to
  // write that down is not a failed send, and must not make one.
  if (outcome === "gone") {
    console.info(`[mail] a scheduled draft was no longer there; nothing was sent (${row.account})`);
    await invoke("mail_scheduled_failed", { id: row.id, failure: "gone", error: "draft gone" }).catch(() => undefined);
    return;
  }
  await recordSent(invoke, row.id);
}

/**
 * Send every scheduled draft whose time has come. One run at a time; the
 * store's claim keeps a second copy of the app off the same rows.
 */
export function runScheduledSends(): Promise<void> {
  if (running) return running;
  running = (async () => {
    const invoke = tauriInvoke();
    if (!invoke) return;
    // Sends the store has not recorded yet: try again, before anything new.
    for (const id of [...sentNotRecorded]) await recordSent(invoke, id);
    const rows = ((await invoke("mail_scheduled_take_due", {})) as Row[] | null) ?? [];
    for (const row of rows) {
      if (sentNotRecorded.has(row.id)) continue;
      await sendAndRecord(invoke, row);
    }
  })()
    .catch((err) => console.warn("[mail] the scheduled sender failed:", err))
    .finally(() => {
      running = null;
    });
  return running;
}

let started = false;

/**
 * Look for due messages now, every half minute, and when the network or
 * the window comes back (a computer waking from sleep). The main window
 * only. A look is cheap: one read of the local store.
 */
export function startScheduledSender(): void {
  if (started || !tauriInvoke()) return;
  started = true;
  void runScheduledSends();
  setInterval(() => void runScheduledSends(), LOOK_EVERY_MS);
  window.addEventListener("online", () => void runScheduledSends());
  window.addEventListener("focus", () => void runScheduledSends());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void runScheduledSends();
  });
}
