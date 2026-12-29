/**
 * Named signatures: the old one of each mailbox comes along, a mailbox can
 * sign new messages and replies differently, and a send picks the right one.
 * Every address and signature is invented.
 */

import { setMailStore } from "@/lib/mail/store";
import { outgoingSignature } from "@/lib/mail/outgoing-signature";
import { getMailSignatureBook, getMailSignatureSettings, setMailSignatureBook } from "@/lib/mail/settings";
import {
  defaultsOf,
  EMPTY_BOOK,
  mailboxesSigningWith,
  parseSignatureBook,
  settingsFromBook,
  withDefaults,
  withoutSignature,
  withSignature,
} from "@/lib/mail/signature-book";

import { check, suite } from "./harness.mjs";

const WORK = "ida.holm@aavang.example";
const HOME = "ida@home.example";
const CLUB = "ida@sangkor.example";
const NEW = "ida@new.example";

function fakeStore(entries) {
  const values = new Map(entries);
  return {
    values,
    settings: { get: async (key) => values.get(key) ?? null, set: async (key, value) => void values.set(key, value) },
  };
}

suite(async () => {
  let store = fakeStore([
    [`mail_signature:${WORK}`, JSON.stringify({ signature: "<p>Ida Holm</p>", includeOnNew: true, onReplies: "every" })],
    [`mail_signature:${HOME}`, JSON.stringify({ signature: "<p>Ida</p>", includeOnNew: false, onReplies: "never" })],
    [`mail_signature:${CLUB}`, JSON.stringify({ signature: "<p>Ida Holm</p>", includeOnNew: true, onReplies: "first" })],
  ]);
  setMailStore(store);
  const all = [WORK, HOME, CLUB, NEW];

  const book = await getMailSignatureBook(all);
  check("each old signature is there under its address, the same one once",
    book.signatures.map((s) => s.name).join() === [WORK, HOME].join(), JSON.stringify(book.signatures));
  const same = JSON.stringify(await getMailSignatureBook(all));
  check("reading twice gives the same ids", same === JSON.stringify(book));
  check("reading writes nothing", store.values.size === 3);
  const before = await Promise.all(all.map(getMailSignatureSettings));
  await setMailSignatureBook(book);
  const after = await Promise.all(all.map(getMailSignatureSettings));
  check("when a message is signed does not change by the move",
    before.every((b, i) => (b.signature ? b.includeOnNew : false) === after[i].includeOnNew));
  check("nor how replies are", after.map((a) => a.onReplies).join() === "every,never,first,never", after.map((a) => a.onReplies).join());
  check("a mailbox that never signed has none", defaultsOf(book, NEW).fresh === null);

  // Another signature for replies.
  let next = withSignature(book, { id: "short", name: "Short", html: "<p>I.</p>" }, all);
  check("a second signature is nobody's default", mailboxesSigningWith(next, "short", all).length === 0);
  next = withDefaults(next, WORK.toUpperCase(), { reply: "short" });
  await setMailSignatureBook(next);
  check("a new message has the one", (await outgoingSignature({ account: WORK })) === "<p>Ida Holm</p>");
  check("a reply has the other", (await outgoingSignature({ account: WORK, threadId: "t" })) === "<p>I.</p>");
  check("a forward too", (await outgoingSignature({ account: WORK, forward: {} })) === "<p>I.</p>");
  check("and an Outlook forward", (await outgoingSignature({ account: WORK, appendixHtml: "<hr>" })) === "<p>I.</p>");
  check("the message's own copy wins", (await outgoingSignature({ account: WORK, threadId: "t", signatureHtml: "<p>Hi</p>" })) === "<p>Hi</p>");
  check("and no signature is none", (await outgoingSignature({ account: WORK, includeSignature: false })) === "");

  const gone = withoutSignature(next, "short");
  check("a deleted signature is off its mailboxes, and theirs stay otherwise",
    defaultsOf(gone, WORK).reply === null && defaultsOf(gone, WORK).fresh !== null);

  const first = withSignature(EMPTY_BOOK, { id: "a", name: "A", html: "<p>A</p>" }, [WORK, HOME]);
  check("the first signature signs for every mailbox", mailboxesSigningWith(first, "a", [WORK, HOME]).length === 2);
  check("on new messages and the first reply",
    settingsFromBook(first, HOME).includeOnNew && settingsFromBook(first, HOME).onReplies === "first");

  check("a broken book is no book", parseSignatureBook("{") === null && parseSignatureBook("[]") === null);
  check("a default that names no signature is none",
    parseSignatureBook(JSON.stringify({ signatures: [], defaults: { [WORK]: { fresh: "x" } } })).defaults[WORK].fresh === null);
  store = fakeStore([["mail_signatures", "{"], [`mail_signature:${WORK}`, JSON.stringify({ signature: "<p>Ida Holm</p>" })]]);
  setMailStore(store);
  check("and the old signature still signs", (await outgoingSignature({ account: WORK })) === "<p>Ida Holm</p>");
});
