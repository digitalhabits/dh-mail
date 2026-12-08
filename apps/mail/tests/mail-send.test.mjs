/**
 * Sending, on each provider.
 *
 * The bytes that leave for Gmail are an RFC 822 message; what leaves for
 * Graph is JSON. The same composer input must come out the other end with
 * the same recipients, the same subject, the same signature rendered the
 * same way, and threaded under the same message. The signature is the one
 * this guards hardest: for a year the Outlook path sent it bare and the
 * Gmail path sent it styled.
 */

import { rescheduleScheduledMailMessage, sendMailMessage } from "@/lib/mail/inbox";
import {
  ALMA,
  fakeMailProviders,
  fakeMailStore,
  GMAIL,
  OUTLOOK,
  rawOfGmailSend,
} from "./fake-mail.mjs";
import { check, suite } from "./harness.mjs";
import { decodeMimeParts } from "./mime-decode.mjs";

/** The rendered signature block, as both providers must send it. */
const SIGNATURE_BLOCK = /<div style="margin-top:16px;font-size:13px;line-height:1.5;color:#444">Sigrid Sten<br><a href="https:\/\/vaerksted\.example" style="color:#444;text-decoration:underline">/;

const message = (account, extra = {}) => ({
  account,
  to: [ALMA.email],
  cc: [],
  subject: "Re: Thursday?",
  body: "Thursday is fine.",
  html: "<p>Thursday is <b>fine</b>.</p>",
  ...extra,
});

suite(async () => {
  // ---- Gmail -----------------------------------------------------------------
  let { calls } = fakeMailStore();
  let { requests } = fakeMailProviders();
  let result = await sendMailMessage(message(GMAIL, {
    threadId: "g3",
    inReplyTo: "<g3m2@gmail.com>",
    references: "<g3m1@example.org> <g3m2@gmail.com>",
  }));
  const send = requests.find((r) => r.url.endsWith("/messages/send"));
  check("gmail: one message is posted", send?.method === "POST");
  check("gmail: in the thread it answers", send?.body.threadId === "g3");
  check("gmail: and the answer carries the ids",
    result.messageId === "sent-1" && result.threadId === "g3", JSON.stringify(result));

  const raw = rawOfGmailSend(send);
  check("gmail: the From carries the name Gmail puts on the address",
    /^From: "Sigrid Sten" <me@gmail\.com>$/m.test(raw), raw.match(/^From:.*$/m)?.[0]);
  check("gmail: To and Subject are the composer's",
    /^To: alma@example\.org$/m.test(raw) && /^Subject: Re: Thursday\?$/m.test(raw));
  check("gmail: it threads under the tip",
    /^In-Reply-To: <g3m2@gmail\.com>$/m.test(raw) &&
      /^References: <g3m1@example\.org> <g3m2@gmail\.com>$/m.test(raw));
  check("gmail: Date header is valid RFC 5322",
    /^Date: (Sun|Mon|Tue|Wed|Thu|Fri|Sat), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} \+0000$/m.test(raw),
    raw.match(/^Date:.*$/m)?.[0]);
  check("gmail: the body goes as text and html",
    /multipart\/alternative/.test(raw) && /text\/plain/.test(raw) && /text\/html/.test(raw));

  // Text and HTML parts use quoted-printable rather than base64.
  const leafParts = decodeMimeParts(raw);
  const plainPart = leafParts.find((p) => /text\/plain/i.test(p.contentType));
  const htmlPart = leafParts.find((p) => /text\/html/i.test(p.contentType));
  check("gmail: text and html parts use quoted-printable",
    plainPart?.encoding === "quoted-printable" && htmlPart?.encoding === "quoted-printable",
    `${plainPart?.encoding} / ${htmlPart?.encoding}`);
  check("gmail: the plain part carries the words and the signature as text",
    Boolean(plainPart?.body.includes("Thursday is fine.")) &&
      Boolean(plainPart?.body.replace(/\r\n/g, "\n").includes("Sigrid Sten\nVærksted")),
    plainPart?.body.slice(0, 200));
  check("gmail: the html part carries the styled signature",
    SIGNATURE_BLOCK.test(htmlPart?.body ?? ""), htmlPart?.body.match(/<div style="margin-top:16px[^>]*>[^<]*/)?.[0]);

  // ---- Outlook, a reply ---------------------------------------------------------
  ({ calls } = fakeMailStore());
  ({ requests } = fakeMailProviders());
  result = await sendMailMessage(message(OUTLOOK, { threadId: "o1" }));
  const createReply = requests.find((r) => r.url.endsWith("/createReply"));
  const patch = requests.find((r) => r.method === "PATCH");
  const sent = requests.find((r) => r.url.endsWith("/send"));
  check("outlook: a reply is created on the newest message of the conversation",
    createReply?.url.includes("/me/messages/o1m2/createReply"), createReply?.url);
  check("outlook: then filled in, then sent",
    patch?.url.endsWith("/me/messages/reply-draft-1") &&
      sent?.url.endsWith("/me/messages/reply-draft-1/send"),
    `${patch?.url} ${sent?.url}`);
  check("outlook: with the composer's recipients and subject",
    patch?.body.toRecipients?.[0]?.emailAddress?.address === ALMA.email &&
      patch?.body.subject === "Re: Thursday?",
    JSON.stringify(patch?.body.toRecipients));
  check("outlook: the html body carries the words",
    patch?.body.body?.content.includes("<p>Thursday is <b>fine</b>.</p>"));
  check("outlook: and the same styled signature Gmail sends",
    SIGNATURE_BLOCK.test(patch?.body.body?.content ?? ""),
    patch?.body.body?.content.match(/<div style="margin-top:16px[^>]*>[^<]*/)?.[0]);
  check("outlook: the conversation is kept", result.threadId === "o1");

  // ---- Outlook, a new message --------------------------------------------------
  ({ requests } = fakeMailProviders());
  await sendMailMessage(message(OUTLOOK, { subject: "A new one" }));
  const fresh = requests.find((r) => r.url.endsWith("/me/sendMail"));
  check("outlook: a message with no thread is sent outright",
    fresh?.method === "POST" && fresh.body.message.subject === "A new one" &&
      fresh.body.saveToSentItems === true);

  // ---- What both refuse ----------------------------------------------------------
  let refused = null;
  try {
    await sendMailMessage(message(GMAIL, { to: [], cc: [], bcc: [] }));
  } catch (err) {
    refused = err;
  }
  check("nobody on the envelope is refused before anything is sent",
    refused?.status === 400, `${refused?.status} ${refused?.message}`);

  // A morning far in the future, on purpose: a scheduled time that has
  // passed is refused before the provider is asked, so the day this date
  // arrived, the test began failing about the wrong thing.
  // Gmail has no send time: the message waits as a draft on the server,
  // and the app sends that draft at the time (docs/mail-send-later.md).
  ({ requests } = fakeMailProviders());
  const scheduledBefore = calls.length;
  await sendMailMessage(message(GMAIL, { sendAt: "2033-04-05T09:00:00.000Z" }));
  const draft = requests.find((r) => r.url.endsWith("/drafts") && r.method === "POST");
  check("gmail: send later saves the whole message as a draft, and sends nothing",
    Boolean(draft?.body?.message?.raw) && !requests.some((r) => r.url.endsWith("/messages/send")));
  const added = calls.slice(scheduledBefore).find((c) => c.op === "mail_scheduled_add");
  check("gmail: and schedules that draft for its time",
    added?.args.message.draftId === "draft-1" &&
      added?.args.message.provider === "gmail" &&
      added?.args.message.sendAt === Date.parse("2033-04-05T09:00:00.000Z"),
    JSON.stringify(added?.args));

  ({ requests } = fakeMailProviders());
  await sendMailMessage(message(OUTLOOK, { sendAt: "2033-04-05T09:00:00.000Z" }));
  const held = requests.find((r) => r.url.endsWith("/me/sendMail"));
  check("outlook: send later hands the time to Exchange",
    held?.body.message.singleValueExtendedProperties?.[0]?.value === "2033-04-05T09:00:00.000Z",
    JSON.stringify(held?.body.message.singleValueExtendedProperties));

  // Change time on Outlook: the held draft gets its new time, and is
  // handed back to Exchange — the two steps Send now takes, with a time.
  ({ requests } = fakeMailProviders());
  await rescheduleScheduledMailMessage({ account: OUTLOOK, id: "held-ol-1", sendAt: "2033-04-06T10:00:00.000Z" });
  const patched = requests.find((r) => r.method === "PATCH" && r.url.includes("/me/messages/held-ol-1"));
  const resent = requests.find((r) => r.method === "POST" && r.url.endsWith("/me/messages/held-ol-1/send"));
  check("outlook: change time sets the new time on the held draft, then sends it",
    patched?.body?.singleValueExtendedProperties?.[0]?.value === "2033-04-06T10:00:00.000Z" &&
      Boolean(resent) && requests.indexOf(patched) < requests.indexOf(resent),
    JSON.stringify(requests.map((r) => `${r.method} ${r.url}`)));
});
