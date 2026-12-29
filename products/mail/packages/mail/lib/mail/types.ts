/** Client-safe DTOs for the Mail tab (no server-only imports). */

import type { MailChatRef } from "@/lib/mail/chat-types";

export type MailTab = "people" | "other";

/**
 * The providers a mailbox can come from.
 *
 * One name, here, for every file that names them. If each file has its own
 * copy, a third provider means finding each one by hand.
 */
export type MailProvider = "gmail" | "outlook" | "exchange";

/**
 * Something to do to a conversation that only the reader can do.
 *
 * The right-click menu on a list row offers every action the reader's own
 * strip offers, and these five need the messages themselves — to quote, to
 * carry, to lay out, to seed a window with. A row holds a summary, so the
 * list opens the thread and names the action; the reader does it once the
 * messages are in. See `pendingAction` in ThreadPane.
 */
export type MailThreadAction =
  | "reply"
  | "replyAll"
  | "forward"
  | "print"
  | "popOut"
  /** A copy of the message, in a new one, to send again to somebody else. */
  | "editAsNew";

export type { MailChatRef };

export type MailThreadSummary = {
  /** Gmail account (mailbox) this thread copy lives in. */
  account: string;
  threadId: string;
  subject: string;
  /** Display name/email of the counterpart shown in the list row. */
  fromName: string;
  fromEmail: string;
  snippet: string;
  /** ISO timestamp of the newest message. */
  lastAt: string;
  /** The newest message is a draft, so `lastAt` is the draft's time. */
  latestIsDraft?: boolean;
  unread: boolean;
  messageCount: number;
  tab: MailTab;
  /**
   * Everyone on the thread except our own addresses, deduped by email.
   * Lets the People view key group conversations (3+ correspondents) by
   * their participant set instead of whoever happened to write last.
   */
  externalParticipants: { name: string; email: string }[];
  /**
   * We wrote one of its messages. The row then leads its people with "me,",
   * as Gmail's does. Absent on rows from an older cache.
   */
  fromMe?: boolean;
  /**
   * The record the counterpart belongs to (affiliation label), if known.
   * A stored name: the list cache keeps rows, so it stays as it is.
   */
  crmName?: string;
  /** The logo of the matched record, when present. A stored name too. */
  crmLogoUrl?: string;
  /**
   * When the list came from search, the message that matched — open the
   * thread centered on this id instead of the newest tip.
   */
  focusMessageId?: string;
  /** Bound into a multi-part conversation (optional chat-style prefs). */
  chat?: MailChatRef;
  /** Thread includes a calendar invite (.ics / meeting request). */
  hasCalendarInvite?: boolean;
  /**
   * The thread carries a real file, so the list can say so before it opens.
   *
   * Real means a file somebody attached. A signature logo is a picture in the
   * body, and both providers already know the difference — Gmail by the part's
   * disposition, Graph by `isInline`.
   */
  hasAttachments?: boolean;
  /** When the reader last forwarded this thread (ISO), if they did: the row's arrow. */
  forwardedAt?: string;
  /** When the reader last answered it under a new subject (ISO): the row's reply arrow. */
  repliedApartAt?: string;
  /** Short when-label for the list chip, e.g. "Thu 7 Aug, 10:00". */
  calendarInviteWhen?: string;
  /** ISO wake time when this row is from the Snoozed list. */
  snoozedUntil?: string;
  /**
   * Normalized RFC 822 Message-ID of the newest message. The same
   * conversation cc'd into several of our mailboxes shares one tipId, so
   * clients merging per-account fetches can collapse duplicate copies the
   * same way the unified server list does.
   */
  tipId?: string;
  /**
   * The messages the newest message names in its References and
   * In-Reply-To, as `tipId` is written, newest last. A row in another
   * mailbox whose tip is one of them is the earlier half of the same
   * conversation: the reader answered from another address. See
   * `dedupeThreadsByTip`.
   */
  tipRefs?: string[];
  /**
   * The same message, in other mailboxes of ours.
   *
   * A row is one conversation as far as the reader can see, and when the
   * mail behind it arrived in two of their mailboxes the list shows one row
   * (see dedupeThreadsByTip). Whatever is done to the row has to be done to
   * every copy: delete one and the other quietly takes the row's place, the
   * same subject in the same spot, and the reader deletes it again — which
   * by then is the next conversation along. Client-side only; the server
   * never sets it.
   */
  alsoIn?: { account: string; threadId: string }[];
};

/** File attachment on a received message (bytes fetched on demand). */
export type MailAttachment = {
  /** Gmail attachment id (for /messages/{id}/attachments/{attachmentId}). */
  attachmentId: string;
  filename: string;
  mimeType: string;
  /** Declared size in bytes (may be 0 when Gmail omits it). */
  size: number;
  /**
   * A calendar invite's own text, when the local copy kept it with the
   * body. The invite card draws from it at once instead of fetching the
   * file first.
   */
  text?: string;
};

export type MailMessage = {
  id: string;
  /**
   * This message's own Subject header when the source carries it.
   *
   * A later bounce or renamed reply changes `thread.subject`, so forwarding
   * or reusing an earlier message reads its own subject rather than the
   * thread's newest one.
   */
  subject?: string;
  fromName: string;
  fromEmail: string;
  toEmails: string[];
  ccEmails: string[];
  /**
   * Bcc, where the source has it: only on the sender's own copy, so only
   * on messages of ours. Absent when there is none.
   */
  bccEmails?: string[];
  /** Where the sender wants the answer (Reply-To). Absent when not named. */
  replyToEmails?: string[];
  sentAt: string | null;
  bodyText: string;
  /** Raw text/html part when present; sanitized client-side before display. */
  bodyHtml?: string;
  /** cid-referenced inline images as data: URIs, keyed by Content-ID. */
  inlineImages?: Record<string, string>;
  /** Named file parts (excludes cid: images already inlined in the HTML). */
  attachments?: MailAttachment[];
  /**
   * What the server did not give when the thread was read: the message says
   * so. Without it, a failed read looks like a mail that is empty, or that
   * has no files. The next read of the thread asks again.
   */
  notLoaded?: "body" | "files";
  /** True when sent by us (this mailbox or another own-org address). */
  own: boolean;
  /**
   * Not read yet when the thread was fetched. Only where the source says
   * so; absent means read or not known. The thread opens on the first one.
   */
  unread?: true;
  /**
   * The message's RFC 5322 Message-ID, angle brackets included.
   *
   * This is the id the protocol threads by, and the one identity a message
   * keeps across providers and clients. Conversation continuity is built on
   * it — see docs/mail-chat-architecture.md.
   */
  rfcMessageId?: string;
  /** Raw In-Reply-To header, when the message carries one. */
  inReplyTo?: string;
  /** Raw References header: Message-IDs, whitespace-separated, oldest first. */
  references?: string;
  /**
   * The mailbox this message is in, when it is not the thread's own: a
   * copy of the conversation in another of the reader's mailboxes, merged
   * in (local-thread.ts). Its body, files and invites are that mailbox's.
   */
  account?: string;
  /**
   * Only on a "sending" bubble: the words that were typed, with no history
   * under them. The sent copy can have a signature between the words and
   * the history, so the two are matched on the words (thread-messages.ts).
   */
  localOwnText?: string;
};

/**
 * A row in the Drafts view: an unsent message, wherever it is kept.
 *
 * Ours live in this app and never reach the provider — that is a deliberate
 * choice, and the badge is what stops it being a surprise.
 */
export type MailDraftRow = {
  /** Stable across a refresh: the provider's message id, or our draft key. */
  id: string;
  /** Where it lives, and what the badge says. */
  origin: "here" | MailProvider;
  /** The mailbox it belongs to. Empty for one of ours that has no From yet. */
  account: string;
  /** The thread to open, when it is a reply to something. */
  threadId: string | null;
  subject: string;
  snippet: string;
  to: string[];
  updatedAt: string | null;
  /**
   * One of ours that was handed to Outlook, and when.
   *
   * Not "sent" — see `handedOver` on the stored draft. The list says so, so
   * a copy left behind by a message that went out through Outlook does not
   * read as a letter nobody finished.
   */
  handedOverAt?: string;
};

/** A draft held by Gmail or Outlook, not by us. */
export type MailProviderDraft = {
  /** The pictures in its text, as data: URIs, keyed by Content-ID. */
  inlineImages?: Record<string, string>;
  /** Its files. The composer fetches them when it opens the draft. */
  attachments?: MailAttachment[];
  /**
   * What identifies it to the provider when we discard it. Gmail wants the id
   * of the draft, which is not the id of its message; Graph wants the message.
   */
  ref: string;
  bodyText: string;
  bodyHtml?: string;
  to: string[];
  cc: string[];
  bcc?: string[];
  updatedAt: string | null;
};

/**
 * A message the provider is holding until a time.
 *
 * Outlook only. It is not sent, and it is not a draft the reader abandoned —
 * it is a message with a time on it, which is why the thread shows it rather
 * than leaving it in a folder nobody has open.
 */
export type MailScheduledMessage = {
  /** The provider's message id: what cancels it, and what sends it. */
  id: string;
  /** ISO time it goes out. */
  sendAt: string;
  /** The mailbox holding it — a list row spans accounts. */
  account: string;
  /** The conversation it belongs to, so a row can open its thread. */
  threadId: string;
  /** Who it goes to, for the row that has no bubble to sit under. */
  toName: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  to: string[];
  cc: string[];
  /** Kept by this computer's own schedule, for Edit. */
  bcc?: string[];
  /**
   * The words carry the signature already: a message the outbox holds was
   * written out whole. Edit then does not put a second one on.
   */
  signed?: boolean;
  /**
   * Its time can be changed where it is: a draft this computer sends, or
   * one Outlook holds in Drafts. Not one held in an Exchange Outbox, which
   * the server will not let go of (docs/mail-exchange-ews.md, 17.1).
   */
  reschedulable?: boolean;
  /**
   * Where it is on its way: waiting for its time, being sent, unconfirmed
   * after a dropped connection, or given up — with the server's words.
   * "stuck": due for more than ten minutes, and the server could not be
   * reached. It is still tried (outbox.rs, `is_stuck`).
   */
  status?: "waiting" | "sending" | "stuck" | "unconfirmed" | "failed";
  error?: string;
  /** Stable RFC Message-ID or client send token for dedup and Sent checks. */
  rfcMessageId?: string;
  /** File summaries for rendering attachment tiles on queued/sending bubbles. */
  attachments?: { filename: string; mimeType: string; size: number }[];
  /**
   * Not sent because Mail was not open within an hour of its time: it
   * waits for the person, who is asked once (MissedScheduledDialog). A
   * "failed" message that is not missed was refused by the server.
   */
  missed?: boolean;
  /**
   * False when the provider has it and the app cannot take it back
   * (Exchange 2019 keeps it in Sent Items): no Cancel, Send now, or Edit,
   * and the reader is sent to the webmail. Absent means it can.
   */
  cancellable?: boolean;
  /**
   * It waits in this computer's outbox, and nowhere else: Unschedule makes
   * its draft here, with its words and files (components/mail/scheduled-undo).
   */
  heldHere?: boolean;
};

/**
 * One message of a thread as its outline shows it (thread-outline.tsx):
 * who, when, the first words, and nothing that needs a body. Read for the
 * whole thread at once, so the outline can show a long thread's messages
 * before the reader has loaded them.
 */
export type MailOutlineItem = {
  id: string;
  sentAt: string | null;
  own: boolean;
  unread?: true;
  fromName: string;
  fromEmail: string;
  /** The first words, as the provider gives them. */
  firstLine: string;
  hasAttachments?: true;
  /** For matching a provider's copy of the same message (Sent and Inbox). */
  rfcMessageId?: string | null;
};

export type MailThreadDetail = {
  account: string;
  threadId: string;
  subject: string;
  /** Short display names of everyone on the thread, "You" first when present. */
  participants: string[];
  /**
   * Chronological window of messages (oldest → newest). Open loads the
   * newest page; older pages are prepended via `before`.
   */
  messages: MailMessage[];
  /** True when more older messages exist than this window. */
  hasOlder: boolean;
  /**
   * How many messages the whole thread holds, drafts excluded — not how many
   * this window carries. Gmail answers it from the thread's id list at no
   * extra cost. Absent on Outlook, where no cheap total exists, except when
   * the window is the whole conversation.
   */
  totalMessageCount?: number;
  /** True when more newer messages exist (search deep-link window). */
  hasNewer: boolean;
  /** Bound into a multi-part conversation (optional chat-style prefs). */
  chat?: MailChatRef;
  /**
   * A reply this thread already has waiting in the provider's Drafts.
   *
   * The reader wrote it in Gmail or Outlook and never sent it. The thread
   * opens with it in the composer, and sending discards it there — otherwise
   * the provider would keep a draft of a message that has gone out.
   */
  providerDraft?: MailProviderDraft;
  /** Headers needed to send a threaded reply. */
  reply: {
    inReplyTo: string;
    references: string;
    /** Reply to the sender only (our own addresses excluded). */
    to: string[];
    cc: string[];
    /** Reply all: sender plus the other recipients of the newest message. */
    allTo: string[];
    allCc: string[];
    /**
     * The mailbox a reply goes from, when not the thread's own: the newest
     * message is only in another mailbox of the reader's, most often their
     * own reply sent from there. Absent: the thread's mailbox.
     */
    from?: string;
  };
};
