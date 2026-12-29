/**
 * Signature settings.
 *
 * What is stored, and the fallbacks to what earlier builds stored. The rules
 * are in signature-book.ts. The store moves strings only. See
 * `@/lib/mail/store/types`.
 */

import { mailStore } from "@/lib/mail/store";
import {
  EMPTY_BOOK,
  parseSignatureBook,
  settingsFromBook,
  signatureAccountKey,
  withOldMailbox,
  type MailSignatureSettings,
  type SignatureBook,
} from "@/lib/mail/signature-book";
import {
  readOnReplies,
  SIGNATURE_ON_REPLIES_DEFAULT,
  type SignatureOnReplies,
} from "@/lib/mail/signature-rules";

export type { MailSignatureSettings };

const SIGNATURE_KEY = "mail_signature";
/** Every signature by name, and each mailbox's defaults. */
const SIGNATURES_KEY = "mail_signatures";

function signatureKey(account: string): string {
  return `${SIGNATURE_KEY}:${signatureAccountKey(account)}`;
}

/** One mailbox's own signature, as builds before the book kept it. */
async function getOldSettings(account: string): Promise<MailSignatureSettings> {
  const raw = await mailStore().settings.get(signatureKey(account));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as {
        signature?: string;
        includeOnNew?: boolean;
        onReplies?: SignatureOnReplies;
        /** What was stored before replies had three answers. */
        includeOnReplies?: boolean;
      };
      const signature = parsed.signature ?? "";
      return {
        signature,
        replySignature: signature,
        includeOnNew: parsed.includeOnNew ?? true,
        onReplies: readOnReplies(parsed),
      };
    } catch {
      // Fall through to the shared signature from before the mailboxes had one each.
    }
  }
  const signature = (await mailStore().settings.get(SIGNATURE_KEY)) ?? "";
  return { signature, replySignature: signature, includeOnNew: true, onReplies: SIGNATURE_ON_REPLIES_DEFAULT };
}

async function storedBook(): Promise<SignatureBook | null> {
  return parseSignatureBook(await mailStore().settings.get(SIGNATURES_KEY));
}

export async function getMailSignatureSettings(account: string): Promise<MailSignatureSettings> {
  const book = await storedBook();
  return (book && settingsFromBook(book, account)) ?? (await getOldSettings(account));
}

/** Every signature, with the mailboxes that a stored book does not know yet read into it. */
export async function getMailSignatureBook(accounts: string[]): Promise<SignatureBook> {
  let book = (await storedBook()) ?? EMPTY_BOOK;
  for (const account of accounts) book = withOldMailbox(book, account, await getOldSettings(account));
  return book;
}

export async function setMailSignatureBook(book: SignatureBook): Promise<void> {
  const clean: SignatureBook = {
    ...book,
    signatures: book.signatures.map((s) => ({ ...s, name: s.name.trim(), html: s.html.trim() })),
  };
  await mailStore().settings.set(SIGNATURES_KEY, JSON.stringify(clean));
  // Also one for each mailbox, so a build from before the book still signs.
  for (const account of Object.keys(clean.defaults)) {
    const { signature, includeOnNew, onReplies } = settingsFromBook(clean, account)!;
    await mailStore().settings.set(
      signatureKey(account),
      JSON.stringify({ signature, includeOnNew, onReplies, includeOnReplies: onReplies === "every" })
    );
  }
}
