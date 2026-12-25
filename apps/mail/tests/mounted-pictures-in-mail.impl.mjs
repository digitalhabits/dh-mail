/** The checks — see mounted-pictures-in-mail.test.mjs. Every fixture is invented. */

import { bodyHasContent, bodyToEmailHtml } from "@/lib/client-email-html";
import { forwardPayload } from "@/components/mail/forward-payload";
import { invalidateConnectedMailAccountsCache } from "@/lib/mail/connected-accounts-cache";
import { buildExchangeDraftMime, sendMailMessage } from "@/lib/mail/inbox-send";
import { draftBodyWithPictures } from "@/lib/mail/import-provider-draft";
import { extractInlineImages, putPicturesBack } from "@/lib/mail/inline-images";
import { isComposeDraftEmpty, isThreadDraftEmpty, sameDraftContent } from "@/lib/mail/local-drafts";
import { losesAPicture, whySendStops } from "@/lib/mail/send-check";
import { createOutlookDraft } from "@/lib/outlook/send";

import { ALMA, fakeMailProviders, fakeMailStore, GMAIL, OUTLOOK, rawOfGmailSend } from "./fake-mail.mjs";
import { fakeGraphFiles } from "./fake-graph-files.mjs";
import { check, suite } from "./harness.mjs";
import { decodeMimeParts } from "./mime-decode.mjs";

const EXCHANGE = "sam@uni.example";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const img = (b64 = PNG) => `<img src="data:image/png;base64,${b64}">`;
const PICTURE = img();
/** Different bytes that stand for a picture: nothing here looks at pixels. */
const bytes = (size, seed) => Buffer.alloc(size, seed).toString("base64");
const file = (filename, contentBase64 = PNG, mimeType = "image/png") => ({ filename, mimeType, contentBase64 });
const pictures = (html) => (html.match(/<img\b/g) ?? []).length;
const threw = async (run) => run().then(() => null, (err) => String(err?.message ?? err));

// ---- What each provider was handed, read the same way ---------------------------

/** A raw message as `{ html, files }`, each file with its Content-ID and bytes. */
function readMime(raw) {
  const leaves = decodeMimeParts(raw);
  const files = leaves
    .filter((p) => /Content-Disposition/i.test(p.head))
    .map((p) => ({
      name: /filename="([^"]+)"/.exec(p.head)?.[1] ?? decodeURIComponent(/filename\*=UTF-8''(\S+)/.exec(p.head)?.[1] ?? ""),
      inline: /Content-Disposition:\s*inline/i.test(p.head),
      contentId: /Content-ID:\s*<([^>]+)>/i.exec(p.head)?.[1],
      bytes: p.rawBody.replace(/\s+/g, ""),
    }));
  return { html: leaves.find((p) => /^text\/html/i.test(p.contentType))?.body ?? "", files, head: raw };
}
const readGraph = (m) => ({
  html: m.body.content,
  files: m.attachments?.map((a) => ({ name: a.name, inline: a.isInline === true, contentId: a.contentId, bytes: a.contentBytes })) ?? [],
});

/** The page's window, with the fake store's shell on it: this suite needs its DOM. */
function install(graphOptions) {
  const page = globalThis.window;
  fakeMailStore();
  const { core } = globalThis.window.__TAURI__;
  globalThis.window = page;
  const exchangeSends = [];
  page.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        if (cmd === "mail_ews_send") {
          exchangeSends.push(args);
          return { sent: true };
        }
        if (cmd === "mail_store_call" && args.args?.provider === "exchange") {
          if (args.op === "accounts.exists") return args.args.email === EXCHANGE;
          if (args.op === "accounts.listForOwner") {
            return [{ email: EXCHANGE, ownerId: "local", historyId: null, lastSyncedAt: null, lastSyncError: null, inMailTab: true }];
          }
        }
        if (cmd === "mail_store_call" && args.op === "messages.list") return { threads: [], nextBefore: null };
        return core.invoke(cmd, args);
      },
    },
  };
  invalidateConnectedMailAccountsCache();
  const { requests } = fakeMailProviders();
  const graph = fakeGraphFiles(graphOptions);
  return { requests, exchangeSends, graph };
}

const PROVIDERS = [
  { name: "Gmail", account: GMAIL, threadId: "g1", read: (w) => readMime(rawOfGmailSend(w.requests.findLast((r) => r.url.endsWith("/messages/send")))) },
  { name: "Exchange", account: EXCHANGE, threadId: "conv-1", read: (w) => readMime(Buffer.from(w.exchangeSends.at(-1).mime, "base64").toString("utf8")) },
  { name: "Outlook", account: OUTLOOK, threadId: "o1", read: (w) => readGraph(w.graph.sent.at(-1)) },
];

/** Each `cid:` in the HTML has one inline part, each inline part is used, and no `data:` is left. */
function whole(mail, wantInline, wantFiles) {
  const cids = [...mail.html.matchAll(/src="cid:([^"]+)"/g)].map((m) => m[1]);
  const inline = mail.files.filter((f) => f.inline);
  const hung = mail.files.filter((f) => !f.inline);
  return (
    !mail.html.includes("data:image") &&
    cids.length === wantInline.length &&
    inline.length === wantInline.length &&
    cids.every((cid, i) => inline.filter((f) => f.contentId === cid).length === 1 && inline.find((f) => f.contentId === cid).bytes === wantInline[i]) &&
    hung.length === wantFiles.length &&
    wantFiles.every((want, i) => hung[i].name === want.filename && hung[i].bytes === want.contentBase64 && !hung[i].contentId)
  );
}
const told = (mail) => JSON.stringify({ html: mail.html.slice(0, 300), files: mail.files.map((f) => ({ ...f, bytes: f.bytes.length })) });

const A = bytes(1500, 1);
const B = bytes(1600, 2);
const CASES = [
  ["an inline picture on its own line", `<p>Look:</p><p>${img(A)}</p>`, [A], []],
  ["a message that is only a picture", `<p>${img(A)}</p>`, [A], []],
  ["an attached picture", "<p>See the file.</p>", [], [file("plan.png", A)]],
  ["an inline picture, then a file", `<p>Look:</p><p>${img(A)}</p>`, [A], [file("plan.png", B)]],
  ["the same picture both ways", `<p>${img(A)}</p>`, [A], [file("plan.png", A)]],
  ["several of each", `<p>${img(A)}</p><p>and</p><p>${img(B)}</p>`, [A, B], [file("one.png", A), file("two.pdf", B, "application/pdf")]],
  ["a name with other letters", "<p>Here.</p>", [], [file("Skærmbillede å.png", A)]],
];

async function eachProvider(provider) {
  for (const reply of [false, true]) {
    for (const [name, editor, inline, files] of CASES) {
      const world = install();
      await sendMailMessage({
        account: provider.account,
        to: [ALMA.email],
        subject: reply ? "Re: Plan" : "Plan",
        body: "Look:",
        html: bodyToEmailHtml(editor),
        attachments: files.map((f) => ({ ...f })),
        ...(reply ? { threadId: provider.threadId, inReplyTo: "<m1@example.org>", references: "<m1@example.org>" } : null),
      });
      const mail = provider.read(world);
      check(`${provider.name}, ${reply ? "a reply" : "a new message"}: ${name}`, whole(mail, inline, files), told(mail));
    }
  }

  // A forward shows the pictures of the message it carries.
  {
    const world = install();
    const source = {
      id: "m1", rfcMessageId: "<m1@example.org>", references: "", fromName: ALMA.name, fromEmail: ALMA.email,
      toEmails: [provider.account], ccEmails: [], sentAt: "2026-09-09T10:00:00Z", own: false,
      bodyText: "The plan.", bodyHtml: '<div>The plan.</div><img src="cid:p1">', inlineImages: { p1: `data:image/png;base64,${A}` },
    };
    const thread = { account: provider.account, threadId: "t1", subject: "Plan", participants: [], messages: [source], totalMessageCount: 1 };
    await sendMailMessage({
      account: provider.account, to: ["bo@example.org"], subject: "Fwd: Plan", body: "",
      forward: forwardPayload({ source, thread, olderParts: [] }),
    });
    const mail = provider.read(world);
    check(`${provider.name}: a forward keeps the pictures of the message it carries`, whole(mail, [A], []), told(mail));
  }

  // Nothing goes when a part of the message cannot.
  for (const [name, html, files, says] of [
    ["a picture that names a part that is not there", '<p>Hi</p><img src="cid:gone">', [], /picture/i],
    ["a picture only this window can read", '<p>Hi</p><img src="blob:http://localhost/1">', [], /picture/i],
    ["a file with no bytes", "<p>Hi</p>", [{ filename: "plan.png", mimeType: "image/png" }], /plan\.png/],
  ]) {
    const world = install();
    const said = await threw(() =>
      sendMailMessage({ account: provider.account, to: [ALMA.email], subject: "Plan", body: "Hi", html, attachments: files })
    );
    const out = world.exchangeSends.length + world.graph.sent.length + world.requests.filter((r) => /\/messages\/send$/.test(r.url)).length;
    check(`${provider.name}: ${name} stops the send, with words`, out === 0 && says.test(said ?? ""), `${out} sent, said: ${said}`);
  }
}

suite(async () => {
  for (const [name, html, want] of [
    ["a picture on a line of its own", `<p>Look:</p><p>${PICTURE}</p>`, 1],
    ["a picture beside words", `<p>Look: ${PICTURE}</p>`, 1],
    ["a message that is only a picture", `<p>${PICTURE}</p>`, 1],
    ["two pictures, each on its own line", `<p>${PICTURE}</p><p><br></p><p>${PICTURE}</p>`, 2],
    ["two pictures on one line", `<p>${PICTURE}${PICTURE}</p>`, 2],
    ["a picture in a list", `<ol><li data-list="bullet"><span class="ql-ui"></span>${PICTURE}</li></ol>`, 1],
    ["a picture in bold", `<p><strong>${PICTURE}</strong></p>`, 1],
  ]) {
    const out = bodyToEmailHtml(html);
    check(`${name} stays in the mail`, pictures(out) === want, `${pictures(out)} of ${want}`);
  }
  check("an empty line is still an empty line", /<p[^>]*><br><\/p>/.test(bodyToEmailHtml("<p>a</p><p><br></p><p>b</p>")));

  for (const provider of PROVIDERS) await eachProvider(provider);

  // ---- Outlook: files as Graph takes them ----------------------------------------
  for (const threadId of [undefined, "o1"]) {
    const big = bytes(5 * 1024 * 1024 + 7, 3);
    const world = install();
    await sendMailMessage({
      account: OUTLOOK, to: [ALMA.email], subject: "Plan", body: "Look", html: bodyToEmailHtml(`<p>${img(A)}</p>`),
      attachments: [file("big.jpg", big, "image/jpeg")], ...(threadId ? { threadId } : null),
    });
    const mail = readGraph(world.graph.sent.at(-1));
    check(`Outlook, ${threadId ? "a reply" : "a new message"}: a file of 5 MB goes in pieces, whole`, whole(mail, [A], [file("big.jpg", big)]), told(mail));
  }
  {
    const world = install({ refuseFile: (f) => f.name === "plan.png" });
    const said = await threw(() =>
      sendMailMessage({ account: OUTLOOK, to: [ALMA.email], subject: "Plan", body: "Look", html: "<p>Look</p>", threadId: "o1", attachments: [file("plan.png", A)] })
    );
    check("Outlook: a file that is refused stops the reply", said !== null && world.graph.sent.length === 0, said);
    check("and leaves no half message in Drafts", world.graph.drafts.size === 0 && world.graph.deleted.length === 1);
  }
  {
    const world = install();
    await createOutlookDraft("t", { to: [ALMA.email], subject: "Plan", html: "<p>Hi</p>", replyToMessageId: "o1m1", attachments: [file("plan.png", A)] });
    const [draft] = world.graph.drafts.values();
    check("Outlook: a reply that is finished in Outlook has its file", draft.attachments.length === 1 && draft.attachments[0].name === "plan.png");
  }

  // ---- Exchange: the copy of a draft on the server --------------------------------
  {
    install();
    const mime = readMime(
      await buildExchangeDraftMime({ account: EXCHANGE, to: [ALMA.email], subject: "Plan", body: "Look", html: bodyToEmailHtml(`<p>${img(A)}</p>`), attachments: [file("plan.png", B)] })
    );
    check("Exchange: a draft on the server has its picture as a part, and its file", whole(mime, [A], [file("plan.png", B)]), told(mime));
  }

  // ---- What Send says in the composer ---------------------------------------------
  const ask = (over) => whySendStops({ files: [], ready: true, editorHtml: "<p>Hi</p>", ...over });
  check("a whole message goes", ask({ editorHtml: `<p>${PICTURE}</p>`, files: [file("a.png")] }) === null);
  check("a file that was not read stops Send, by name", /a\.png/.test(ask({ files: [{ filename: "a.png", error: "Couldn't read file" }] }) ?? ""));
  check("a file or picture still being read stops Send", /preparing/i.test(ask({ ready: false }) ?? ""));
  check("a picture the editor could not take stops Send", /picture/i.test(ask({ editorHtml: '<p><img src="blob:x"></p>' }) ?? ""));
  check("a picture on the web is not a lost one", !losesAPicture('<p><img src="https://x.example/logo.png"></p>'));

  // ---- A picture is something written -----------------------------------------------
  check("a picture alone is a body", bodyHasContent(`<p>${PICTURE}</p>`) && !bodyHasContent("<p><br></p>"));
  const draft = { kind: "thread", mode: "reply", body: `<p>${PICTURE}</p>`, attachments: [], to: [], cc: [], bcc: [], toList: [], ccList: [], bccList: [], subject: "" };
  check("a draft that is only a picture is kept", !isThreadDraftEmpty(draft) && !isComposeDraftEmpty({ ...draft, kind: "compose" }));
  check("and a picture put in is a change to it", !sameDraftContent(draft, { ...draft, body: "<p><br></p>" }));

  // ---- A draft that opens from the server --------------------------------------------
  const lifted = extractInlineImages(bodyToEmailHtml(`<p>Look:</p><p>${img(A)}</p>`));
  const parts = Object.fromEntries(lifted.images.map((i) => [i.contentId, `data:${i.mimeType};base64,${i.contentBase64}`]));
  check("a draft's pictures are back in its text", putPicturesBack(lifted.html, parts).includes(A) && !putPicturesBack(lifted.html, parts).includes("cid:"));
  const opened = draftBodyWithPictures({ bodyText: "Look:", bodyHtml: lifted.html, inlineImages: parts });
  check("and in the composer", pictures(opened) === 1 && opened.includes(A) && opened.includes("Look:"), opened.slice(0, 200));
  const quoted = draftBodyWithPictures({
    bodyText: "Look:\n\nOn Mon, 7 Sep 2026 at 10:00, Alma <alma@example.org> wrote:\n> Old words",
    bodyHtml: `${lifted.html}<div>On Mon, 7 Sep 2026 at 10:00, Alma &lt;alma@example.org&gt; wrote:<br>&gt; Old words</div>`,
    inlineImages: parts,
  });
  check("also when a flat quote is cut from under it", pictures(quoted) === 1 && !quoted.includes("Old words"), quoted.replace(A, "…").slice(0, 300));
});
