/**
 * The signatures by name, and which mailbox signs with which.
 *
 * A signature belongs to the reader, not to a mailbox: they write it once,
 * give it a name, and any message can carry it. Each mailbox then has a
 * signature for new messages and one for replies and forwards, or none.
 *
 * Until 0.14.18 each mailbox had one signature of its own and no name. Such
 * a mailbox is read into the book under its address, until the book is saved
 * with it.
 *
 * The rules and nothing else: no store, no React.
 */

import type { SignatureOnReplies } from "@/lib/mail/signature-rules";

export type SavedSignature = {
  id: string;
  name: string;
  /** Rich HTML; one from an old build can be plain text with [text](url) links. */
  html: string;
};

/** What one mailbox signs with. Null is no signature. */
export type SignatureDefaults = {
  fresh: string | null;
  /** Replies and forwards. */
  reply: string | null;
  /** The first reply in a conversation, or every one. */
  onReplies: "first" | "every";
};

export type SignatureBook = {
  signatures: SavedSignature[];
  /** Keyed by the address in lower case. */
  defaults: Record<string, SignatureDefaults>;
};

/** What a composer and a send ask about one mailbox. */
export type MailSignatureSettings = {
  /** The signature on a new message. */
  signature: string;
  /** The signature on a reply or a forward. */
  replySignature: string;
  includeOnNew: boolean;
  onReplies: SignatureOnReplies;
};

export const EMPTY_BOOK: SignatureBook = { signatures: [], defaults: {} };

export const NO_DEFAULTS: SignatureDefaults = { fresh: null, reply: null, onReplies: "first" };

export const signatureAccountKey = (account: string) => account.trim().toLowerCase();

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The book as stored, or null when there is none that can be read. */
export function parseSignatureBook(raw: string | null): SignatureBook | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.signatures)) return null;
  const signatures = parsed.signatures
    .filter(isRecord)
    .filter((s) => typeof s.id === "string" && typeof s.html === "string")
    .map((s) => ({ id: s.id as string, name: typeof s.name === "string" ? s.name : "", html: s.html as string }));
  const known = new Set(signatures.map((s) => s.id));
  const idOf = (v: unknown) => (typeof v === "string" && known.has(v) ? v : null);
  const defaults: SignatureBook["defaults"] = {};
  for (const [account, row] of Object.entries(isRecord(parsed.defaults) ? parsed.defaults : {})) {
    if (!isRecord(row)) continue;
    defaults[signatureAccountKey(account)] = {
      fresh: idOf(row.fresh),
      reply: idOf(row.reply),
      onReplies: row.onReplies === "every" ? "every" : "first",
    };
  }
  return { signatures, defaults };
}

export function signatureById(book: SignatureBook, id: string | null): SavedSignature | null {
  return id ? (book.signatures.find((s) => s.id === id) ?? null) : null;
}

export function defaultsOf(book: SignatureBook, account: string): SignatureDefaults {
  return book.defaults[signatureAccountKey(account)] ?? NO_DEFAULTS;
}

/** What one mailbox signs with, or null when the book does not know it. */
export function settingsFromBook(book: SignatureBook, account: string): MailSignatureSettings | null {
  const row = book.defaults[signatureAccountKey(account)];
  if (!row) return null;
  const fresh = signatureById(book, row.fresh)?.html ?? "";
  const reply = signatureById(book, row.reply)?.html ?? "";
  return {
    // A send that asks for a signature gets the mailbox's one, whichever
    // default it is on. Whether a message is signed at all is said below.
    signature: fresh || reply,
    replySignature: reply || fresh,
    includeOnNew: Boolean(fresh),
    onReplies: reply ? row.onReplies : "never",
  };
}

/**
 * The book with a mailbox from before it: its signature under its address,
 * or under the name of one that already has the same words. The id is the
 * address too, so reading it twice gives the same answer.
 */
export function withOldMailbox(book: SignatureBook, account: string, old: MailSignatureSettings): SignatureBook {
  const key = signatureAccountKey(account);
  if (book.defaults[key]) return book;
  const html = old.signature.trim();
  if (!html) return { ...book, defaults: { ...book.defaults, [key]: NO_DEFAULTS } };
  const same = book.signatures.find((s) => s.html.trim() === html);
  const id = same?.id ?? `mailbox:${key}`;
  return {
    signatures: same ? book.signatures : [...book.signatures, { id, name: account.trim(), html }],
    defaults: {
      ...book.defaults,
      [key]: {
        fresh: old.includeOnNew ? id : null,
        reply: old.onReplies === "never" ? null : id,
        onReplies: old.onReplies === "every" ? "every" : "first",
      },
    },
  };
}

/** Add a signature, or change the one with its id. The first one signs for every mailbox given. */
export function withSignature(book: SignatureBook, signature: SavedSignature, accounts: string[]): SignatureBook {
  if (book.signatures.some((s) => s.id === signature.id)) {
    return { ...book, signatures: book.signatures.map((s) => (s.id === signature.id ? signature : s)) };
  }
  const next = { ...book, signatures: [...book.signatures, signature] };
  if (book.signatures.length) return next;
  return {
    ...next,
    defaults: Object.fromEntries(
      accounts.map((a) => [signatureAccountKey(a), { fresh: signature.id, reply: signature.id, onReplies: "first" as const }])
    ),
  };
}

/** Take a signature away, and from every mailbox that signs with it. */
export function withoutSignature(book: SignatureBook, id: string): SignatureBook {
  return {
    signatures: book.signatures.filter((s) => s.id !== id),
    defaults: Object.fromEntries(
      Object.entries(book.defaults).map(([account, row]) => [
        account,
        { ...row, fresh: row.fresh === id ? null : row.fresh, reply: row.reply === id ? null : row.reply },
      ])
    ),
  };
}

export function withDefaults(book: SignatureBook, account: string, patch: Partial<SignatureDefaults>): SignatureBook {
  return {
    ...book,
    defaults: { ...book.defaults, [signatureAccountKey(account)]: { ...defaultsOf(book, account), ...patch } },
  };
}

/** The mailboxes that sign with it, of those given. */
export function mailboxesSigningWith(book: SignatureBook, id: string, accounts: string[]): string[] {
  return accounts.filter((a) => {
    const row = defaultsOf(book, a);
    return row.fresh === id || row.reply === id;
  });
}
