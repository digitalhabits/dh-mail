/*
 * The Snoozed tab: the threads that are asleep, from every mailbox.
 *
 * Part of the inbox core; lib/mail/inbox.ts re-exports what the rest of the
 * app uses, so callers import from there.
 */

import { isAppPasswordGmail } from "@/lib/gmail/accounts";
import "server-only";

import { highlightRanges, searchHighlightTerms } from "@/lib/mail/search-highlight";
import { getThreadMetadata, type GmailMessage } from "@/lib/gmail/api";
import { EXCHANGE_SNOOZE_FOLDER } from "@/lib/mail/exchange-snooze";
import { localStoreServes } from "@/lib/mail/local-store";
import { detailWithoutHeldBack } from "@/lib/mail/local-thread";
import { pauseCutOff, shownUnderCutOff } from "@/lib/mail/pause-cut-off";
import {
  filterAccountsForScope,
  type MailAccountScope,
} from "@/lib/mail/account-scope";
import { mailStore } from "@/lib/mail/store";
import { accessTokenFor } from "@/lib/mail/mail-gmail-token";
import { getOutlookMailThread } from "@/lib/mail/outlook-inbox";
import { listConnectedMailAccounts } from "@/lib/mail/providers";
import type { MailStoredMessage } from "@/lib/mail/store/types";
import type { MailThreadSummary } from "@/lib/mail/types";
import { type Classifier, classifyThread, recordLogoFor, recordNameFor, displayName } from "@/lib/mail/thread-classify";
import { METADATA_HEADERS, getClassifier, mapWithConcurrency, messageDate, summarizeGmailThread } from "@/lib/mail/inbox-gmail-common";

/**
 * Whether stored messages still belong in the snooze list (or waking into a
 * paused inbox). A deleted or junked thread never belongs. A woken snooze
 * belongs only while the thread is still in the inbox (or Exchange's Snoozed
 * folder before the worker moves it back), so archiving, deleting, or filing
 * a woken thread never brings it back while paused.
 */
function storedSnoozeStillEligible(
  rows: readonly MailStoredMessage[],
  woken: boolean,
  allowExchangeSnoozeFolder: boolean
): boolean {
  const nonDraft = rows.filter((r) => !r.isDraft);
  if (!nonDraft.length) return false;
  const hasLabel = (r: MailStoredMessage, label: string) => r.labels?.includes(label) === true;
  const inInboxOrSnooze = nonDraft.some(
    (r) => hasLabel(r, "INBOX") || (allowExchangeSnoozeFolder && hasLabel(r, EXCHANGE_SNOOZE_FOLDER))
  );
  if (woken) return inInboxOrSnooze;
  const inTrashOrSpam = nonDraft.some((r) => hasLabel(r, "TRASH") || hasLabel(r, "SPAM"));
  return !inTrashOrSpam || inInboxOrSnooze;
}

/**
 * A snoozed Exchange thread's row, from the local copy (section 16.3), as
 * the Outlook branch builds one from Graph. No call to the server.
 */
export async function exchangeSnoozedRow(
  accountEmail: string,
  threadId: string,
  snoozedUntil: string,
  classifier: Classifier
): Promise<MailThreadSummary | null> {
  const allRows = (await mailStore().messages.thread(accountEmail, threadId)) as MailStoredMessage[];
  const wakeAt = Date.parse(snoozedUntil);
  const woken = Number.isFinite(wakeAt) && wakeAt <= Date.now();
  if (!storedSnoozeStillEligible(allRows, woken, true)) return null;
  // In a paused mailbox, the row as the pause found it: see `heldBackFrom`.
  const cut = pauseCutOff(accountEmail);
  const rows = allRows.filter((r) =>
    shownUnderCutOff({ sentAt: r.sentAt, own: r.isDraft || r.labels?.includes("SENT") === true }, cut)
  );
  const latest = rows.filter((r) => !r.isDraft).sort((a, b) => b.sentAt - a.sentAt)[0];
  if (!latest) return null;
  const from = { name: latest.fromName, email: latest.fromEmail };
  const to = latest.to.map((a) => ({ name: a.name, email: a.email }));
  const cc = latest.cc.map((a) => ({ name: a.name, email: a.email }));
  const { tab, counterpart, externalParticipants, fromMe } = classifyThread({
    accountEmail,
    participants: [from, ...to, ...cc],
    senders: [from],
    latestFrom: from,
    latestTo: to,
    classifier,
  });
  return {
    account: accountEmail,
    threadId,
    subject: latest.subject,
    fromName: displayName(counterpart),
    fromEmail: counterpart.email,
    snippet: latest.snippet,
    lastAt: new Date(latest.sentAt).toISOString(),
    unread: false,
    messageCount: rows.length,
    tab,
    externalParticipants,
    fromMe,
    crmName: recordNameFor(counterpart.email, classifier),
    crmLogoUrl: recordLogoFor(counterpart.email, classifier),
    snoozedUntil,
  };
}

/**
 * A Gmail thread's metadata without the mail a pause holds back: what came
 * in after the mailbox's cut-off (lib/mail/pause-cut-off.ts). Null when
 * nothing is left.
 *
 * A snoozed row is built from the thread as it is now. In a paused mailbox
 * that was the thread with its held-back reply: the row in the Snoozed
 * tab, and the row a snooze put back in the paused inbox when it woke,
 * had the reply's time, first words and unread mark.
 */
function heldBackFrom<T extends { messages?: GmailMessage[] }>(thread: T, cut: number | null): T | null {
  if (cut == null) return thread;
  const messages = (thread.messages ?? []).filter((m) => {
    const labels = m.labelIds ?? [];
    const own = labels.includes("SENT") || labels.includes("DRAFT");
    const at = messageDate(m);
    return shownUnderCutOff({ sentAt: at || Infinity, own }, cut);
  });
  return messages.length ? { ...thread, messages } : null;
}

/** Active snoozes as list rows, soonest wake first. */
export async function listSnoozedThreads(options: {
  account?: string;
  scope?: MailAccountScope;
  clerkUserId: string;
  /** Words typed in the search box; only rows with all of them come back. */
  q?: string;
  /**
   * ISO. The snoozes that have woken since this moment come back too, with
   * their wake time in the past: a paused inbox puts them back
   * (snooze-wake-paused).
   */
  since?: string;
}): Promise<{ accounts: string[]; threads: MailThreadSummary[] }> {
  const scope = options.scope ?? "all";
  const allAccounts = filterAccountsForScope(
    await listConnectedMailAccounts(options.clerkUserId),
    scope
  );
  const accountEmails = new Set(
    allAccounts
      .map((a) => a.email)
      .filter((email) => !options.account || email === options.account)
  );
  const providerByEmail = new Map(
    allAccounts.map((a) => [a.email, a.provider] as const)
  );

  const snoozed = await mailStore().snoozes.listActive(100, options.since);
  const rows = snoozed.filter((r) => accountEmails.has(r.accountEmail));
  if (!rows.length) {
    return { accounts: allAccounts.map((a) => a.email), threads: [] };
  }

  const classifier = await getClassifier(options.clerkUserId);
  const built = await mapWithConcurrency(
    rows,
    async (row): Promise<MailThreadSummary | null> => {
      const accountEmail = row.accountEmail;
      const threadId = row.threadId;
      const snoozedUntil = row.snoozedUntil;
      const provider = providerByEmail.get(accountEmail) ?? "gmail";
      try {
        const wakeAt = Date.parse(snoozedUntil);
        const woken = Number.isFinite(wakeAt) && wakeAt <= Date.now();
        // From the local copy: never a Gmail or Graph read for Exchange.
        // Nor for a Gmail on an app password, which Google's API does not take.
        if (provider === "exchange" || (provider === "gmail" && (await isAppPasswordGmail(accountEmail)))) {
          return await exchangeSnoozedRow(accountEmail, threadId, snoozedUntil, classifier);
        }
        if (provider === "outlook") {
          if (await localStoreServes(accountEmail)) {
            const localRows = (await mailStore().messages.thread(accountEmail, threadId).catch(() => [])) as MailStoredMessage[];
            if (localRows.length && !storedSnoozeStillEligible(localRows, woken, false)) return null;
          }
          // One message is enough for a row. The list rule runs on that
          // message's envelope, the same rule the inbox applies to Graph's
          // newest message.
          // In a paused mailbox the newest message may be one the pause
          // holds back, so a page is read and cut, not one message.
          const paused = pauseCutOff(accountEmail) != null;
          const detail = detailWithoutHeldBack(
            await getOutlookMailThread(accountEmail, threadId, {
              ...(paused ? null : { limit: 1 }),
              markRead: false,
            })
          ).detail;
          if (paused && !detail.messages.length) return null;
          const latest = detail.messages[detail.messages.length - 1];
          const from = latest
            ? { name: latest.fromName, email: latest.fromEmail }
            : undefined;
          const to = (latest?.toEmails ?? []).map((email) => ({
            name: "",
            email,
          }));
          const cc = (latest?.ccEmails ?? []).map((email) => ({
            name: "",
            email,
          }));
          const { tab, counterpart, externalParticipants, fromMe } = classifyThread({
            accountEmail,
            participants: [...(from ? [from] : []), ...to, ...cc],
            senders: from ? [from] : [],
            latestFrom: from,
            latestTo: to,
            classifier,
          });
          return {
            account: accountEmail,
            threadId,
            subject: detail.subject,
            fromName: displayName(counterpart),
            fromEmail: counterpart.email,
            snippet: latest?.bodyText?.slice(0, 160) ?? "",
            lastAt: latest?.sentAt ?? snoozedUntil,
            unread: false,
            messageCount: detail.messages.length,
            tab,
            externalParticipants,
            fromMe,
            crmName: recordNameFor(counterpart.email, classifier),
            crmLogoUrl: recordLogoFor(counterpart.email, classifier),
            snoozedUntil,
          };
        }

        // The same row the inbox builds, minus the invite probe: a snoozed
        // row is a reminder, and the chip is not worth a payload per thread.
        const token = await accessTokenFor(accountEmail);
        const rawThread = await getThreadMetadata(token, threadId, METADATA_HEADERS);
        const rawMsgs = rawThread.messages ?? [];
        const inInbox = rawMsgs.some((m) => m.labelIds?.includes("INBOX"));
        const inTrashOrSpam = rawMsgs.some(
          (m) => m.labelIds?.includes("TRASH") || m.labelIds?.includes("SPAM")
        );
        if (woken ? !inInbox : inTrashOrSpam && !inInbox) return null;
        const thread = heldBackFrom(rawThread, pauseCutOff(accountEmail));
        if (!thread) return null;
        const built = await summarizeGmailThread({
          token,
          accountEmail,
          thread,
          classifier,
          resolveCalendar: false,
          snoozedUntil,
        });
        return built?.summary ?? null;
      } catch (err) {
        console.warn(
          `[mail] snoozed thread fetch failed for ${accountEmail}/${threadId}:`,
          err
        );
        return null;
      }
    }
  );

  // The Snoozed list is short and already in hand, so a search over it
  // is a look at each row: sender, subject, and the first words, with
  // the words the rows would mark. Filters such as has:attachment name
  // no text and leave every row in.
  const terms = searchHighlightTerms(options.q ?? "");
  const threads = built.filter((t): t is MailThreadSummary => t != null);
  const matching = terms.length
    ? threads.filter((t) => {
        const hay = [t.fromName, t.fromEmail, t.subject, t.snippet].filter(Boolean).join(" ");
        return terms.every((term) => highlightRanges(hay, [term]).length > 0);
      })
    : threads;
  return {
    accounts: allAccounts.map((a) => a.email),
    threads: matching,
  };
}
