/**
 * Did a draft's words already go out?
 *
 * A thread can open on a draft of a reply that was already sent. Then the
 * reader lands in the composer with the old words in it, and can send them
 * a second time. Why the draft lives on is not known for certain. This is the net under it: when one of our
 * own messages in the thread carries the draft's words, the draft is
 * spent, whatever kept it.
 *
 * Words, not markup: the draft is the composer's HTML, the message is what
 * the provider stored. Both are cut down to letters, digits and single
 * spaces, in lower case.
 *
 * A yes deletes the draft, so it must be sure. A corrected mail starts like
 * the one it corrects. So:
 *
 * - All the draft's words must be in the message, not only the first ones.
 * - The message's own part, without its quote, has room for a signature
 *   beside them, but not for much more. If it says more, the draft can be a
 *   shorter version of it.
 * - Every file of the draft must be on the message.
 * - Under 24 characters is too little to tell by: "Hi" is in every message.
 *
 * A wrong no shows words that were sent. The writer can discard those.
 *
 * No React here, on purpose: this is the part a suite reads.
 */

import { stripQuotedReplies } from "@/lib/email-mime";
import { draftHtmlToText, stripInlineQuotedReply } from "@/lib/mail/import-provider-draft";

const MIN_CHARS = 24;
/** Room for a signature in the message, beside the draft's words. */
const SIGNATURE_CHARS = 300;

/** Letters and digits of any script, single spaces, lower case. */
export function wordsOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The draft's words: its HTML (or text) as text. */
function draftWords(body: string): string {
  return wordsOf(/<[a-z][\s\S]*>/i.test(body) ? draftHtmlToText(body) : body);
}

type SentMessage = {
  own: boolean;
  bodyText?: string;
  bodyHtml?: string;
  isDraft?: boolean;
  attachments?: readonly { filename: string }[];
};

/** What a message says, read from its text and from its HTML: a list has
    numbers in the one and none in the other. */
function readings(message: SentMessage): string[] {
  return [message.bodyText?.trim() ?? "", draftHtmlToText(message.bodyHtml ?? "")].filter(Boolean);
}

/**
 * True when a message of ours in `messages` already carries all the draft's
 * words and all its files. Drafts and other people's messages do not count.
 */
export function draftWordsWentOut(
  draftBody: string,
  messages: readonly SentMessage[],
  draftFiles: readonly { filename: string }[] = []
): boolean {
  const words = draftWords(draftBody);
  if (words.length < MIN_CHARS) return false;
  return messages.some((m) => {
    if (!m.own || m.isDraft) return false;
    const sentFiles = new Set((m.attachments ?? []).map((f) => f.filename));
    if (draftFiles.some((f) => !sentFiles.has(f.filename))) return false;
    return readings(m).some((text) => {
      if (!wordsOf(text).includes(words)) return false;
      const ownPart = wordsOf(stripInlineQuotedReply(stripQuotedReplies(text)));
      return ownPart.length <= words.length + SIGNATURE_CHARS;
    });
  });
}
