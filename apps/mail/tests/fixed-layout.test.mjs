/**
 * Which mails stand in the middle of a wide card.
 *
 * Over the whole window a mail laid out at a fixed width is centred in its
 * card, as a browser shows it. A short letter sent as HTML is not: centred,
 * it read as oddly indented.
 */

import { isFixedLayout } from "@/lib/mail/fixed-layout";

import { check, suite } from "./harness.mjs";

suite(async () => {
  check("a newsletter's 600px table is a fixed layout", isFixedLayout(620, 600) === true);
  check("a short letter that can wrap to one word is not", isFixedLayout(180, 40) === false);
  check("nor a long letter sent wide", isFixedLayout(1400, 90) === false);
  check("nor a one-word letter, however unbreakable", isFixedLayout(160, 160) === false);
  check("a letter with a wide picture in it is held to the picture", isFixedLayout(900, 600) === false);
});
