/**
 * Offline sending, safe Sent-Items verification before retry, and optimistic
 * bubble deduplication across long delays.
 *
 * Covers the exact commute failure mode:
 * - Send pressed with poor connectivity -> laptop closed -> retried 45 minutes later.
 * - Optimistic bubble must deduplicate against the real synced copy (by RFC Message-ID
 *   and by forward-window body match for Outlook Graph) with no duplicate bubble.
 * - Exchange and Outlook outbox workers must check Sent Items before retrying an
 *   unconfirmed mid-flight drop so a recipient never receives two emails.
 */

import {
  collectRefusedOutboxRfcIds,
  filterRefusedPhantomMessages,
  mergeNewestThreadPage,
  optimisticCoveredBy,
  visibleThreadOutboxItems,
} from "@/components/mail/thread-messages";
import { rememberOutlookAccessToken } from "@/lib/mail/outlook-token";
import {
  classifyExchangeSendError,
  classifyOutlookSendError,
  extractBccFromMime,
  flushExchangeOutbox,
  flushOutlookOutbox,
} from "@/lib/mail/provider-outbox";
import { check, suite } from "./harness.mjs";

const EX = "sam@uni.example";
const OL = "nora@work.example";

function makeMessage(extra = {}) {
  return {
    id: "m-real",
    fromName: "Sam Example",
    fromEmail: "sam.alias@uni.example",
    toEmails: ["alex@student.example"],
    ccEmails: [],
    sentAt: "2026-11-30T09:23:00.000Z",
    bodyText: "Thanks for the draft! See you later.",
    own: true,
    ...extra,
  };
}

suite(async () => {
  // ---- 1. Optimistic bubble deduplication across a 45-minute commute ----------
  const trainLocal = makeMessage({
    id: "local-1700000000000",
    fromName: "You",
    fromEmail: EX,
    sentAt: "2026-11-30T08:38:00.000Z", // 45 minutes before the real 09:23 copy
    rfcMessageId: "<commute-42@uni.example>",
    localOwnText: "Thanks for the draft! See you later.",
    bodyText: "Thanks for the draft! See you later.\n\n> Earlier message",
  });
  const officeReal = makeMessage({
    id: "ews-item-99",
    sentAt: "2026-11-30T09:23:00.000Z",
    rfcMessageId: "<commute-42@uni.example>",
    bodyText: "Thanks for the draft! See you later.\n\nSam Example\n\n> Earlier message",
  });

  check(
    "optimistic bubble matches real message by RFC Message-ID even 45 minutes later",
    optimisticCoveredBy(trainLocal, [officeReal])
  );

  const merged = mergeNewestThreadPage(
    {
      account: EX,
      threadId: "t-1",
      subject: "Draft notes",
      participants: ["Alex"],
      messages: [trainLocal],
      hasOlder: false,
      hasNewer: false,
      reply: { inReplyTo: "", references: "", to: ["alex@student.example"], cc: [], allTo: [], allCc: [] },
    },
    {
      account: EX,
      threadId: "t-1",
      subject: "Draft notes",
      participants: ["Alex"],
      messages: [officeReal],
      hasOlder: false,
      hasNewer: false,
      reply: { inReplyTo: "", references: "", to: ["alex@student.example"], cc: [], allTo: [], allCc: [] },
    }
  );
  check(
    "mergeNewestThreadPage drops the train local bubble once the office copy arrives",
    merged.messages.length === 1 && merged.messages[0].id === "ews-item-99",
    JSON.stringify(merged.messages.map((m) => m.id))
  );

  // Outlook Graph rewrites Message-ID, so fallback matches forward in time too.
  const outlookLocal = makeMessage({
    id: "local-1700000000001",
    sentAt: "2026-11-30T08:38:00.000Z",
    rfcMessageId: "<local-only@work.example>",
    localOwnText: "Thanks for the draft! See you later.",
  });
  const outlookReal = makeMessage({
    id: "graph-item-55",
    sentAt: "2026-11-30T09:23:00.000Z",
    rfcMessageId: "<graph-rewritten@outlook.example>",
    bodyText: "Thanks for the draft! See you later.\n\nSignature block",
  });
  check(
    "fallback matches a retried Outlook copy sent 45 minutes after the local bubble",
    optimisticCoveredBy(outlookLocal, [outlookReal])
  );

  // An identical older message from an hour BEFORE localAt must NOT swallow the new bubble.
  const olderIdentical = makeMessage({
    id: "old-real",
    sentAt: "2026-11-30T07:30:00.000Z",
    rfcMessageId: "<older@work.example>",
    bodyText: "Thanks for the draft! See you later.",
  });
  check(
    "an older message with identical words does not falsely cover a newer local bubble",
    !optimisticCoveredBy(outlookLocal, [olderIdentical])
  );

  // ---- 2. MIME Bcc extraction & error classification --------------------------
  const sampleMime =
    "From: Sam <sam@uni.example>\r\nTo: alex@student.example\r\nBcc: Hidden <bcc1@uni.example>, bcc2@uni.example\r\nSubject: Hi\r\n\r\nBody";
  check(
    "extractBccFromMime reads Bcc addresses for EWS CreateItem",
    extractBccFromMime(sampleMime).join(",") === "bcc1@uni.example,bcc2@uni.example"
  );
  check(
    "connect-only EWS error is transient and NOT unconfirmed",
    classifyExchangeSendError(new Error("ews:network: The server did not answer. connect: connection refused")).unconfirmed === false
  );
  check(
    "mid-flight EWS timeout IS transient and unconfirmed",
    classifyExchangeSendError(new Error("ews:network: The server did not answer. operation timed out")).unconfirmed === true
  );
  check(
    "EWS quota fault is permanent",
    classifyExchangeSendError(new Error("ews:fault: ErrorQuotaExceeded: Full")).kind === "permanent"
  );
  check(
    "Outlook 503 is transient and NOT unconfirmed; 504 IS unconfirmed",
    classifyOutlookSendError(Object.assign(new Error("busy"), { status: 503 })).unconfirmed === false &&
      classifyOutlookSendError(Object.assign(new Error("timeout"), { status: 504 })).unconfirmed === true
  );

  // ---- 3. Exchange outbox worker: mid-flight drop -> Sent check prevents duplicate ----
  let dueRows = [];
  const calls = [];
  let ewsSendOutcome = () => ({ sent: true });
  let ewsFindOutcome = () => null;

  globalThis.window = {
    __TAURI__: {
      core: {
        invoke: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd === "mail_outbox_take_due") {
            const out = dueRows;
            dueRows = [];
            return out;
          }
          if (cmd === "mail_ews_send") return ewsSendOutcome(args);
          if (cmd === "mail_ews_find_sent_by_message_id") return ewsFindOutcome(args);
          if (cmd === "mail_outbox_record_sent") return null;
          if (cmd === "mail_outbox_unreachable") return null;
          if (cmd === "mail_outbox_clear_unconfirmed") return true;
          if (cmd === "mail_outbox_failed") return true;
          if (cmd === "mail_store_call") return null;
          return null;
        },
      },
    },
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  // Case A: Mid-flight timeout marks row unconfirmed.
  calls.length = 0;
  dueRows = [
    {
      id: 10,
      account: EX,
      threadId: "t-1",
      recipients: ["alex@student.example"],
      subject: "Draft",
      to: ["alex@student.example"],
      sendAt: Date.now(),
      attempts: 0,
      provider: "exchange",
      rfcMessageId: "<drop-10@uni.example>",
      unconfirmed: false,
      raw: sampleMime,
    },
  ];
  ewsSendOutcome = () => {
    throw new Error("ews:network: The server did not answer. operation timed out");
  };
  await flushExchangeOutbox(EX);
  const unreach = calls.find((c) => c.cmd === "mail_outbox_unreachable");
  check(
    "Exchange mid-flight timeout marks outbox row unconfirmed",
    unreach?.args.id === 10 && unreach?.args.unconfirmed === true,
    JSON.stringify(unreach)
  );

  // Case B: Reconnect finds message already in Sent Items -> marks sent WITHOUT sending again!
  calls.length = 0;
  dueRows = [
    {
      id: 10,
      account: EX,
      threadId: "t-1",
      recipients: ["alex@student.example"],
      subject: "Draft",
      to: ["alex@student.example"],
      sendAt: Date.now(),
      attempts: 0,
      provider: "exchange",
      rfcMessageId: "<drop-10@uni.example>",
      unconfirmed: true,
      raw: sampleMime,
    },
  ];
  ewsFindOutcome = () => "sent-item-777";
  ewsSendOutcome = () => {
    throw new Error("must not call mail_ews_send when already in Sent Items");
  };
  const confirmedCount = await flushExchangeOutbox(EX);
  check(
    "when Sent Items already has the Message-ID, Exchange marks it sent with zero duplicate send",
    confirmedCount === 1 &&
      calls.some((c) => c.cmd === "mail_ews_find_sent_by_message_id" && c.args.messageId === "<drop-10@uni.example>") &&
      calls.some((c) => c.cmd === "mail_outbox_record_sent" && c.args.id === 10) &&
      !calls.some((c) => c.cmd === "mail_ews_send"),
    JSON.stringify(calls.map((c) => c.cmd))
  );

  // Case C: Reconnect confirms Sent Items does NOT have it -> clears unconfirmed and sends once!
  calls.length = 0;
  dueRows = [
    {
      id: 11,
      account: EX,
      threadId: "t-1",
      recipients: ["alex@student.example"],
      subject: "Draft",
      to: ["alex@student.example"],
      sendAt: Date.now(),
      attempts: 0,
      provider: "exchange",
      rfcMessageId: "<absent-11@uni.example>",
      unconfirmed: true,
      raw: sampleMime,
    },
  ];
  ewsFindOutcome = () => null;
  ewsSendOutcome = () => ({ sent: true });
  const retriedCount = await flushExchangeOutbox(EX);
  check(
    "when Sent Items confirms absence, Exchange clears unconfirmed and sends once",
    retriedCount === 1 &&
      calls.some((c) => c.cmd === "mail_outbox_clear_unconfirmed" && c.args.id === 11) &&
      calls.filter((c) => c.cmd === "mail_ews_send").length === 1 &&
      calls.some((c) => c.cmd === "mail_outbox_record_sent" && c.args.id === 11),
    JSON.stringify(calls.map((c) => c.cmd))
  );

  // ---- 4. Outlook outbox worker: Sent check by DHClientSendId prevents duplicate ----
  calls.length = 0;
  rememberOutlookAccessToken(OL, "tok-1");
  dueRows = [
    {
      id: 20,
      account: OL,
      threadId: "o-1",
      recipients: ["alex@student.example"],
      subject: "Notes",
      to: ["alex@student.example"],
      sendAt: Date.now(),
      attempts: 0,
      provider: "outlook",
      rfcMessageId: "<ol-drop-20@work.example>",
      unconfirmed: true,
      raw: JSON.stringify({
        account: OL,
        to: ["alex@student.example"],
        subject: "Notes",
        body: "Hello",
      }),
    },
  ];
  globalThis.window.__TAURI__.core.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "mail_outbox_take_due") {
      const out = dueRows;
      dueRows = [];
      return out;
    }
    if (cmd === "mail_store_call" && args.op === "accounts.getToken") {
      return { refreshToken: "rt-1", ownerId: "local" };
    }
    return null;
  };
  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.includes("oauth2/v2.0/token")) {
      return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
    }
    if (s.includes("/me/mailFolders/sentitems/messages")) {
      return new Response(JSON.stringify({ value: [{ id: "ol-sent-99" }] }), { status: 200 });
    }
    throw new Error(`must not send again when already in Sent Items: ${s}`);
  };
  const olConfirmed = await flushOutlookOutbox(OL);
  check(
    "Outlook checks Sent Items by DHClientSendId and marks sent with zero duplicate send",
    olConfirmed === 1 &&
      fetchedUrls.some((u) => u.includes("DHClientSendId") && u.includes("ol-drop-20")) &&
      calls.some((c) => c.cmd === "mail_outbox_record_sent" && c.args.id === 20),
    JSON.stringify({ olConfirmed, fetchedUrls })
  );

  // ---- 5. Permanently refused 552 send vs phantom synced server copy ----------
  const refusedRfc = "<refused-552@uni.example>";
  const unconfirmedRfc = "<unconfirmed-drop@uni.example>";
  const phantomCopy = makeMessage({
    id: "gmail-phantom-1",
    rfcMessageId: refusedRfc,
    bodyText: "Sending the test archive.",
  });
  const realConfirmedCopy = makeMessage({
    id: "gmail-real-2",
    rfcMessageId: unconfirmedRfc,
    bodyText: "Checking in after the train.",
  });
  const refusedRow = {
    id: "375",
    sendAt: "2026-12-04T14:13:20.000Z",
    account: EX,
    threadId: "t-1",
    toName: "Alex",
    subject: "Archive",
    bodyText: "Sending the test archive.",
    to: ["alex@student.example"],
    cc: [],
    status: "failed",
    error: "The mail server blocked this message or an attachment for security reasons (552).",
    rfcMessageId: refusedRfc,
  };
  const unconfirmedRow = {
    ...refusedRow,
    id: "376",
    status: "unconfirmed",
    error: "The mail server did not confirm the send. Check Sent before you send it again.",
    rfcMessageId: unconfirmedRfc,
  };

  const refusedIds = collectRefusedOutboxRfcIds({}, [refusedRow, unconfirmedRow]);
  check(
    "collectRefusedOutboxRfcIds includes permanently failed rows and excludes unconfirmed rows",
    refusedIds.has("refused-552@uni.example") && !refusedIds.has("unconfirmed-drop@uni.example"),
    JSON.stringify([...refusedIds])
  );

  const filteredMsgs = filterRefusedPhantomMessages([phantomCopy, realConfirmedCopy], refusedIds);
  check(
    "filterRefusedPhantomMessages hides the phantom refused copy and keeps the unconfirmed copy",
    filteredMsgs.length === 1 && filteredMsgs[0].id === "gmail-real-2",
    JSON.stringify(filteredMsgs.map((m) => m.id))
  );

  const shownOutbox = visibleThreadOutboxItems(
    [refusedRow, unconfirmedRow],
    {},
    [phantomCopy, realConfirmedCopy]
  );
  check(
    "visibleThreadOutboxItems keeps a permanently failed row even if a phantom copy shares its Message-ID, while unconfirmed yields to a real copy",
    shownOutbox.length === 1 && shownOutbox[0].id === "375",
    JSON.stringify(shownOutbox.map((r) => r.id))
  );

  const failedLocalBubble = makeMessage({
    id: "local-1796000000000",
    rfcMessageId: refusedRfc,
    bodyText: "Sending the test archive.",
  });
  const mergedRefused = mergeNewestThreadPage(
    {
      account: EX,
      threadId: "t-1",
      subject: "Archive",
      participants: ["Alex"],
      messages: [failedLocalBubble],
      hasOlder: false,
      hasNewer: false,
      reply: { inReplyTo: "", references: "", to: ["alex@student.example"], cc: [], allTo: [], allCc: [] },
    },
    {
      account: EX,
      threadId: "t-1",
      subject: "Archive",
      participants: ["Alex"],
      messages: [phantomCopy],
      hasOlder: false,
      hasNewer: false,
      reply: { inReplyTo: "", references: "", to: ["alex@student.example"], cc: [], allTo: [], allCc: [] },
    },
    { refusedRfcIds: refusedIds }
  );
  check(
    "mergeNewestThreadPage keeps the failed local bubble and suppresses the phantom server copy",
    mergedRefused.messages.length === 1 && mergedRefused.messages[0].id === "local-1796000000000",
    JSON.stringify(mergedRefused.messages.map((m) => m.id))
  );
});
