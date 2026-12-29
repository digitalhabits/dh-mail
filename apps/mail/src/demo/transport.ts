/**
 * The app, answering itself. For screenshots.
 *
 * Every call the interface makes goes through one transport — that is the
 * whole of the seam this needs. Demo mode swaps the real one, which reaches
 * Gmail and Graph, for this, which reaches `demo/data.ts`. Not a line of the
 * interface knows the difference, so a picture taken here is a picture of
 * the app as it ships.
 *
 * Nothing signs in and nothing is stored: the mailbox is invented, and the
 * app never touches the keychain or the database in this mode. Switch it on
 * with `pnpm app:dev:demo`, or by adding `?demo=1` in the browser.
 *
 * Paths this does not know about answer `{ success: true }` with an empty
 * body. That is deliberate: the interface asks for a dozen optional things
 * (scheduled sends, chat parts, contact sources) and a screenshot needs none
 * of them, but it must not fall over for want of an answer.
 */

import {
  DEMO_ACCOUNT,
  DEMO_NAME,
  DEMO_SECOND_ACCOUNT,
  demoContacts,
  demoImage,
  demoPdf,
  demoThreadDetail,
  demoThreads,
  demoSideThreads,
} from "./data";
import { settingsFromBook, type SignatureBook } from "@/lib/mail/signature-book";
// What a build adds around the interface, if anything. See build-aliases.mjs.
import { demoTeamAnswer } from "@/team-shell";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** The JSON that a request carries, or undefined when it carries none. */
function sentJson(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") return undefined;
  try {
    return JSON.parse(init.body);
  } catch {
    return undefined;
  }
}

function accountRows(email: string) {
  return [
    {
      email,
      clerkUserId: "demo",
      historyId: null,
      lastSyncedAt: new Date().toISOString(),
      lastSyncError: null,
      inMailTab: true,
    },
  ];
}

/**
 * The invented invite behind `invite.ics`.
 *
 * Thursday the 20th at 11:00 for an hour, which is the day and the hour the
 * message beside it asks for. Written out here rather than taken from a real
 * one: the mailbox in this mode is made up, and an invite carries names,
 * addresses and a meeting link.
 *
 * The date is fixed rather than worked out from today. A screenshot is worth
 * having only if it says the same thing tomorrow.
 */
function demoInviteIcs(): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Digital Habits//Demo//EN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    "UID:demo-studio-visit@digitalhabits.invalid",
    "DTSTAMP:20260817T090000Z",
    "DTSTART:20260820T090000Z",
    "DTEND:20260820T100000Z",
    "SUMMARY:Studio visit — Karen Kanin",
    "LOCATION:Værkstedet, yard entrance",
    "DESCRIPTION:A group of six, about an hour.",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/**
 * One demo message as its source, for Show original.
 *
 * Built from the invented message itself, so it says what the reader shows.
 * Without it the sheet showed the catch-all answer, `{"success":true}`.
 */
function demoMessageSource(messageId: string): Response {
  const all = [...demoThreads(), ...demoSideThreads("trash"), ...demoSideThreads("junk")];
  for (const thread of all) {
    const m = thread.messages.find((x) => x.id === messageId);
    if (!m) continue;
    const lines = [
      `From: ${m.fromName} <${m.fromEmail}>`,
      `To: ${m.toEmails.join(", ")}`,
      ...(m.ccEmails.length ? [`Cc: ${m.ccEmails.join(", ")}`] : []),
      `Subject: ${thread.summary.subject}`,
      ...(m.sentAt ? [`Date: ${new Date(m.sentAt).toUTCString()}`] : []),
      `Message-ID: ${m.rfcMessageId ?? `<${m.id}@demo.invalid>`}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      m.bodyText,
      "",
    ];
    return new Response(lines.join("\r\n"), {
      status: 200,
      headers: { "content-type": "message/rfc822; charset=utf-8" },
    });
  }
  return new Response("No such message", { status: 404 });
}

/** The bytes behind an attachment: drawn or written here, never shipped. */
function attachmentBody(filename: string, mimeType: string): Response {
  if (mimeType.includes("calendar") || /\.ics$/i.test(filename)) {
    return new Response(demoInviteIcs(), {
      status: 200,
      headers: { "content-type": "text/calendar; charset=utf-8" },
    });
  }
  if (mimeType === "application/pdf" || /\.pdf$/i.test(filename)) {
    // A fresh buffer, because a Response wants one it owns.
    return new Response(demoPdf(filename.replace(/\.pdf$/i, "")).slice().buffer, {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  }
  const seed = [...filename].reduce((n, c) => n + c.charCodeAt(0), 0);
  const png = demoImage(seed);
  if (!png) return new Response("", { status: 404 });
  return new Response(png.slice().buffer, {
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

/** The invented out-of-office reply. `enabled` false is the "set up" half. */
function demoAutoReply(account: string, enabled = true) {
  const day = 24 * 60 * 60 * 1000;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const isGmail = account === DEMO_ACCOUNT;
  return {
    account,
    provider: isGmail ? "gmail" : "outlook",
    subjectSupported: true,
    enabled,
    subject: "Away from the studio",
    bodyHtml:
      "<p>Thanks for your mail. I am away from the studio until Monday and not reading email while I am gone. I will reply when I am back.</p><p>Vera</p>",
    restrictToContacts: false,
    startTime: enabled ? start.getTime() - day : null,
    endTime: enabled ? start.getTime() + 5 * day : null,
    needsReconnect: false,
  };
}

/**
 * What the reader deleted for good in this session. The demo stores nothing,
 * so a reload brings it all back, which is what a demo should do.
 */
const purged = new Set<string>();

/** A demo thread's outline: every message, as the outline route answers. */
function demoOutline(threadId: string | null) {
  return (demoThreadDetail(threadId ?? "")?.messages ?? []).map((m) => ({
    id: m.id,
    sentAt: m.sentAt,
    own: m.own,
    ...(m.unread ? { unread: true as const } : null),
    fromName: m.fromName,
    fromEmail: m.fromEmail,
    firstLine: (m.bodyText ?? "").split("\n").find((l) => l.trim())?.trim() ?? "",
    ...(m.attachments?.length ? { hasAttachments: true as const } : null),
  }));
}

/** What the reader sent to Trash in this session: out of the inbox, into Trash. */
const trashed = new Set<string>();

type DemoFolder = { account: string; name: string; count: number; role?: string };

function startingFolders(): DemoFolder[] {
  return [
    /*
      The ones the provider manages, as a real mailbox reports them.
      Without them, the rail in this mode shows an account with three
      folders and none of the places mail actually is. That is not
      what the app looks like for anybody.

      `role` is what sorts them above the rest and draws each as
      itself; the rail puts them in its own order, so the order here
      does not matter.
    */
    { account: DEMO_ACCOUNT, name: "Inbox", count: 0, role: "inbox" },
    { account: DEMO_ACCOUNT, name: "Archive", count: 0, role: "archive" },
    { account: DEMO_ACCOUNT, name: "Drafts", count: 3, role: "drafts" },
    { account: DEMO_ACCOUNT, name: "Sent", count: 0, role: "sent" },
    { account: DEMO_ACCOUNT, name: "Junk", count: 2, role: "junk" },
    { account: DEMO_ACCOUNT, name: "Trash", count: 0, role: "trash" },
    { account: DEMO_ACCOUNT, name: "Exhibitions", count: 12 },
    { account: DEMO_ACCOUNT, name: "Suppliers", count: 5 },
    { account: DEMO_ACCOUNT, name: "Receipts", count: 31 },
  ];
}

/** The folders as this visit left them. The demo has no server to keep them. */
let demoFolders: DemoFolder[] | null = null;

/** The same answers as the app's own route (standalone-api.ts). */
function changeDemoFolders(method: string, input: unknown) {
  const sent = (input ?? {}) as { name?: string; newName?: string; account?: string };
  const name = sent.name?.trim() ?? "";
  const account = sent.account ?? DEMO_ACCOUNT;
  const list = (demoFolders ??= startingFolders());
  const isIt = (f: DemoFolder) =>
    f.account === account && f.name.toLowerCase() === name.toLowerCase();
  if (!name) return { success: false, error: "A folder name is required" };
  if (method === "POST") {
    const folder = { account, name, count: 0 };
    demoFolders = [...list, folder];
    return { success: true, folder };
  }
  if (method === "PATCH") {
    const newName = sent.newName?.trim() ?? "";
    if (!newName) return { success: false, error: "Both the old and the new name are required" };
    const old = list.find(isIt);
    const folder = { account, name: newName, count: old?.count ?? 0 };
    demoFolders = list.map((f) => (isIt(f) ? { ...f, name: newName } : f));
    return { success: true, folder };
  }
  if (method === "DELETE") {
    demoFolders = list.filter((f) => !isIt(f));
    return { success: true };
  }
  return { success: false, error: `${method} on folders is not built yet` };
}

let demoSignatures: SignatureBook = {
  signatures: [
    { id: "workshop", name: "Workshop", html: `<p>${DEMO_NAME}</p><p>Vinter Værksted</p>` },
    { id: "short", name: "Short", html: "<p>Vera</p>" },
    {
      id: "press",
      name: "Press",
      html: `<p><strong>${DEMO_NAME}</strong></p><p>Press contact, Vinter Værksted</p><p><a href="https://vaerksted.example">vaerksted.example</a></p>`,
    },
  ],
  defaults: {
    [DEMO_ACCOUNT]: { fresh: "workshop", reply: "short", onReplies: "first" },
    [DEMO_SECOND_ACCOUNT]: { fresh: "short", reply: null, onReplies: "first" },
  },
};

export async function handleDemoMailApi(
  path: string,
  init?: RequestInit
): Promise<Response> {
  const url = new URL(path, "http://demo.invalid");
  const q = url.searchParams;
  const threads = demoThreads();

  switch (url.pathname) {
    case "/api/mail/delete-forever": {
      const input = JSON.parse(String(init?.body ?? "{}")) as { threadId?: string };
      if (input.threadId) purged.add(input.threadId);
      return json({ success: true });
    }

    case "/api/mail/trash":
    case "/api/mail/untrash": {
      const input = JSON.parse(String(init?.body ?? "{}")) as { threadId?: string };
      if (input.threadId) {
        if (url.pathname.endsWith("/trash")) trashed.add(input.threadId);
        else trashed.delete(input.threadId);
      }
      return json({ success: true });
    }

    case "/api/mail/threads":
      return json({ success: true, threads: demoThreadRows(q, threads), nextCursor: null });

    // The demo's mail is all recent, so there is no older mail to find.
    case "/api/mail/threads/older":
      return json({ success: true, threads: [], missed: null });

    case "/api/mail/thread": {
      const thread = demoThreadDetail(q.get("id") ?? "");
      if (!thread) return json({ error: "No such thread" });
      return json({ success: true, thread });
    }

    // The outline of a demo thread: its own messages, all of them loaded.
    case "/api/mail/message/source":
      return demoMessageSource(q.get("messageId") ?? "");

    case "/api/mail/thread-outline":
      return json({ success: true, items: demoOutline(q.get("id")) });

    case "/api/mail/attachment": {
      return attachmentBody(
        q.get("filename") ?? "file",
        q.get("mimeType") ?? ""
      );
    }

    case "/api/gmail/accounts":
      return json({
        success: true,
        accounts: accountRows(DEMO_ACCOUNT),
        configError: null,
      });

    case "/api/outlook/accounts":
      return json({
        success: true,
        accounts: accountRows(DEMO_SECOND_ACCOUNT),
        configError: null,
      });

    // Kept for the visit, so New folder, Rename and Delete have something
    // to change. It used to answer every method with the list, so a new
    // folder came back without `folder` and the app said "Cannot read
    // properties of undefined (reading 'name')".
    case "/api/mail/folders": {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") return json(changeDemoFolders(method, sentJson(init)));
      return json({ success: true, folders: (demoFolders ??= startingFolders()) });
    }

    case "/api/mail/contacts":
      return json({ success: true, contacts: demoContacts() });

    // The same shape as the app's own route (standalone-api.ts): the
    // settings at the top level, not under a key. The old `{ settings }`
    // left the signature undefined, and Add signature blanked the window.
    case "/api/mail/signature":
      return json(settingsFromBook(demoSignatures, url.searchParams.get("account") ?? DEMO_ACCOUNT));

    // Kept until the page is loaded again, so the choices can be tried.
    case "/api/mail/signatures":
      if (init?.method === "PUT") demoSignatures = sentJson(init) as SignatureBook;
      return json(demoSignatures);

    // The out-of-office reply, so the row under the account in Settings and
    // the dialog behind its Edit button have something to show. One account
    // is away and the other is not, which is both halves of the row. The end
    // is a few days out from today rather than a fixed date, because the row
    // only reads "Out of office" while the end is still ahead.
    // `?away=0` starts with nobody away: the README's first picture is the
    // inbox and nothing else (scripts/mail-readme-screenshots.mjs).
    case "/api/mail/autoreply":
      return json(demoAutoReplyAnswer(init));

    case "/api/mail/sender-name":
      return json({ success: true, settings: { name: DEMO_NAME } });

    // A send in demo mode goes nowhere, and says so plainly rather than
    // pretending: a screenshot of a sent message is not worth a surprise.
    case "/api/mail/send":
      return json({ error: "Demo mode — nothing is sent" });

    default: {
      // A build with a team layer answers its own paths over demo data
      // too. This one has none. See `@/team-shell`.
      const team = demoTeamAnswer(url.pathname, sentJson(init));
      if (team !== undefined) return json(team);
      break;
    }
  }

  return json(emptyAnswer(url.pathname));
}

/** The rows of a thread list: the inbox, Trash or Junk, with a search. */
function demoThreadRows(q: URLSearchParams, threads: ReturnType<typeof demoThreads>) {
  // The Trash and Junk tabs ask by view. The account's own Trash and Junk
  // in the rail ask by the folder's name, as a provider's folder does.
  const folder = q.get("folder") ?? { Trash: "trash", Junk: "junk" }[q.get("label") ?? ""];
  const side = folder === "trash" || folder === "junk" ? folder : null;
  // A conversation keeps its id when it goes to Trash, as it does with
  // both providers. That is what the list's one-minute hide has to cope
  // with: see lib/mail/hidden-rows.ts.
  const pool =
    side === "trash"
      ? [...threads.filter((t) => trashed.has(t.summary.threadId)), ...demoSideThreads("trash")]
      : side
        ? demoSideThreads(side)
        : threads.filter((t) => !trashed.has(t.summary.threadId));
  const rows = pool
    .map((t) => t.summary)
    .filter((r) => !purged.has(r.threadId));
  const search = (q.get("q") ?? "").trim().toLowerCase();
  return search
    ? rows.filter((r) =>
        `${r.subject} ${r.fromName} ${r.snippet}`
          .toLowerCase()
          .includes(search)
      )
    : rows;
}

/**
 * The out-of-office reply, so the row under the account in Settings and
 * the dialog behind its Edit button have something to show. One account
 * is away and the other is not, which is both halves of the row. The end
 * is a few days out from today rather than a fixed date, because the row
 * only reads "Out of office" while the end is still ahead.
 * `?away=0` starts with nobody away: the README's first picture is the
 * inbox and nothing else (scripts/mail-readme-screenshots.mjs).
 */
function demoAutoReplyAnswer(init?: RequestInit): Record<string, unknown> {
  const awayOn =
    typeof window === "undefined" ||
    new URLSearchParams(window.location.search).get("away") !== "0";
  const away = demoAutoReply(DEMO_ACCOUNT, awayOn);
  if ((init?.method ?? "GET").toUpperCase() === "POST") {
    const input = init?.body ? JSON.parse(String(init.body)) : {};
    return { autoReply: { ...away, ...input } };
  }
  return {
    success: true,
    autoReplies: [away, demoAutoReply(DEMO_SECOND_ACCOUNT, false)],
  };
}

/** Everything else: enough of an answer to keep the interface upright. */
function emptyAnswer(pathname: string): Record<string, unknown> {
  const empty: Record<string, unknown> = { success: true };
  if (pathname.includes("contact-lists")) empty.lists = [];
  if (pathname.includes("contact-sources")) empty.sources = [];
  if (pathname.includes("autoreply")) empty.autoReplies = [];
  if (pathname.includes("scheduled")) empty.messages = [];
  if (pathname.includes("snoozed")) empty.threads = [];
  if (pathname.includes("chat/parts")) empty.parts = [];
  if (pathname.includes("drafts")) empty.drafts = [];
  return empty;
}
