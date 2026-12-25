/**
 * A scheduled message is a draft on the mail server, but it is not a
 * started reply (2026-12-25).
 *
 * Outlook keeps a scheduled message in Drafts, with a time on it. The
 * conversation took it for a started reply: its words filled the reply box,
 * and Discard there deleted the scheduled message. Edit lost its Bcc and
 * its files. fetch is replaced here; nothing leaves the machine.
 *
 * Every address, word and file is invented.
 */

import { setMailStore } from "@/lib/mail/store";
import { discardProviderDraft, getMailThread, listProviderDrafts, listScheduledMailMessages, scheduledMessageFiles } from "@/lib/mail/inbox";

import { check, suite } from "./harness.mjs";

const me = "vera@outlook.test";
const chat = "conv-1";
const address = (a) => ({ emailAddress: { address: a, name: "" } });
const graph = (id, extra = {}) => ({
  id,
  conversationId: chat,
  subject: "Plan",
  body: { contentType: "html", content: `<p>words of ${id}</p>` },
  from: address(me),
  toRecipients: [address("bo@example.org")],
  ccRecipients: [],
  bccRecipients: [],
  receivedDateTime: "2026-12-01T09:00:00Z",
  sentDateTime: "2026-12-01T09:00:00Z",
  isRead: true,
  isDraft: true,
  ...extra,
});
const heldMail = graph("held", {
  bccRecipients: [address("nils@example.org")],
  receivedDateTime: "2026-12-03T09:00:00Z",
  sentDateTime: "2026-12-03T09:00:00Z",
  body: { contentType: "html", content: '<p>Later.</p><img src="cid:pic1">' },
  singleValueExtendedProperties: [{ id: "SystemTime 0x3FEF", value: "2099-01-01T08:00:00Z" }],
});
const started = graph("started");
const incoming = graph("in", { isDraft: false, from: address("bo@example.org"), toRecipients: [address(me)] });

let mailbox = [];
const deleted = [];
const b64 = Buffer.from("Step one.").toString("base64");
const files = [
  { "@odata.type": "#microsoft.graph.fileAttachment", id: "f1", name: "plan.txt", contentType: "text/plain", size: 9, isInline: false, contentBytes: b64 },
  { "@odata.type": "#microsoft.graph.fileAttachment", id: "p1", name: "pic.png", contentType: "image/png", size: 9, isInline: true, contentId: "pic1", contentBytes: b64 },
];
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

globalThis.window = {
  __TAURI__: {
    core: { invoke: async (cmd) => (cmd === "oauth_token_request" ? { status: 200, body: { access_token: "at" } } : null) },
  },
};
globalThis.fetch = async (url, init) => {
  const at = new URL(String(url));
  if (!at.hostname.includes("graph")) return json({ access_token: "token", expires_in: 3600 });
  const path = decodeURIComponent(at.pathname).replace("/v1.0/me", "");
  if (init?.method === "DELETE") {
    deleted.push(path);
    return new Response(null, { status: 204 });
  }
  const file = /^\/messages\/held\/attachments\/(\w+)/.exec(path);
  if (file) return json(files.find((f) => f.id === file[1]));
  if (path === "/messages/held/attachments") return json({ value: files.map(({ contentBytes, contentId, ...meta }) => meta) });
  if (path === "/messages/held") return json(heldMail);
  if (path === "/messages") {
    const draftsOnly = (at.searchParams.get("$filter") ?? "").includes("isDraft eq true");
    // Graph gives the property only when `$expand` asks for it.
    const expand = (at.searchParams.get("$expand") ?? "").includes("0x3FEF");
    const rows = mailbox.filter((m) => !draftsOnly || m.isDraft);
    return json({ value: rows.map(({ singleValueExtendedProperties: p, ...m }) => (expand && p ? { ...m, singleValueExtendedProperties: p } : m)) });
  }
  return json({ value: [] });
};

setMailStore({
  settings: { get: async () => null, set: async () => {} },
  sync: { list: async () => [], set: async () => {} },
  accounts: {
    exists: async (provider) => provider === "outlook",
    listForOwner: async (provider) => (provider === "outlook" ? [{ email: me, ownerId: "local" }] : []),
    listAll: async (provider) => (provider === "outlook" ? [{ email: me, ownerId: "local" }] : []),
    getToken: async () => ({ refreshToken: "refresh", ownerId: "local" }),
    replaceToken: async () => {},
  },
  chats: { findBinding: async () => null, reconcilePartCount: async () => {} },
});

suite(async () => {
  mailbox = [incoming, heldMail];
  let thread = await getMailThread(me, chat, { markRead: false });
  check("a scheduled reply is not put in the reply box", !thread.providerDraft, JSON.stringify(thread.providerDraft));

  mailbox = [incoming, started, heldMail];
  thread = await getMailThread(me, chat, { markRead: false });
  check("a started reply beside it still is", thread.providerDraft?.ref === "started", thread.providerDraft?.ref);

  mailbox = [heldMail];
  thread = await getMailThread(me, chat, { markRead: false });
  check("a conversation that is only a scheduled message opens", thread.subject === "Plan" && !thread.providerDraft, thread.subject);

  mailbox = [incoming, started, heldMail];
  const drafts = await listProviderDrafts(me);
  check("Drafts lists the started one only", drafts.map((d) => d.id).join() === "started", JSON.stringify(drafts.map((d) => d.id)));

  await discardProviderDraft({ account: me, ref: "held", threadId: chat });
  check("a discard never deletes a scheduled message", deleted.length === 0, deleted.join());
  await discardProviderDraft({ account: me, ref: "started", threadId: chat });
  check("and still deletes a started reply", deleted.join() === "/messages/started", deleted.join());

  const [row] = await listScheduledMailMessages({ account: me, threadId: chat });
  check("the scheduled message has its Bcc", row?.bcc?.join() === "nils@example.org", JSON.stringify(row?.bcc));
  check("and says that it is signed", row?.signed === true);

  const got = await scheduledMessageFiles({ account: me, id: "held" });
  check("Edit gets its file", got.attachments.length === 1 && got.attachments[0].filename === "plan.txt" && got.attachments[0].contentBase64 === b64, JSON.stringify(got.attachments));
  check("and the picture in its words", got.html?.includes(`data:image/png;base64,${b64}`), got.html);
  check("and nothing is deleted for it", deleted.length === 1);
});
