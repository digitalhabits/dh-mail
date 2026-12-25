/**
 * Asked when Send is pressed: does the mail carry what the composer shows?
 *
 * A mail must never go out without a picture or a file that the composer
 * showed, with nothing said. The other rules stand where the mail is built
 * (`refuseLostParts` in inbox-send.ts). This one stands in the composer,
 * while the message is still open and the writer can put it right.
 *
 * No React, so a test can read it.
 */

import { bodyToEmailHtml } from "@/lib/client-email-html";
import { mailSay } from "@/lib/mail/i18n-strings";
import { extractInlineImages, picturesThatWouldBeLost } from "@/lib/mail/inline-images";

type StripFile = { filename: string; contentBase64?: string; error?: string };

const pictureCount = (html: string) => (html.match(/<img\b/gi) ?? []).length;

/** True when a picture in the editor would not be in the mail. */
export function losesAPicture(editorHtml: string): boolean {
  if (!pictureCount(editorHtml)) return false;
  const html = bodyToEmailHtml(editorHtml);
  if (pictureCount(html) !== pictureCount(editorHtml)) return true;
  const lifted = extractInlineImages(html);
  return picturesThatWouldBeLost(lifted.html, lifted.images.map((i) => i.contentId)).length > 0;
}

/** Why Send must stop, in the writer's words. Null when the mail is whole. */
export function whySendStops(input: {
  /** The files in the strip, read or not. */
  files: readonly StripFile[];
  /** False while a file or a picture is still being read. */
  ready: boolean;
  /** The body as the editor holds it. */
  editorHtml: string;
}): string | null {
  const failed = input.files.find((f) => f.error);
  if (failed) return mailSay("fileNotReadNotSent", { name: failed.filename });
  if (!input.ready) return mailSay("stillPreparingAttachments");
  if (losesAPicture(input.editorHtml)) return mailSay("pictureWouldBeLost");
  return null;
}
