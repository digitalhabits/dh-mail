/**
 * Which mails stand in the middle of a wide card.
 *
 * Over the whole window a mail laid out at a fixed width is centred in its
 * card, as a browser shows it. A short letter sent as HTML is not: centred,
 * it read as oddly indented.
 */

import { isFixedLayout, settledWidth } from "@/lib/mail/fixed-layout";

import { check, suite } from "./harness.mjs";

suite(async () => {
  check("a newsletter's 600px table is a fixed layout", isFixedLayout(620, 600) === true);
  check("a short letter that can wrap to one word is not", isFixedLayout(180, 40) === false);
  check("nor a long letter sent wide", isFixedLayout(1400, 90) === false);
  check("nor a one-word letter, however unbreakable", isFixedLayout(160, 160) === false);
  check("a letter with a wide picture in it is held to the picture", isFixedLayout(900, 600) === false);

  /*
    The card of a fixed mail moved left and right by a pixel on every frame
    (2026-12-10). The frame measured 641 at one zoom and 640 at the next, and
    each answer made the other zoom.
  */
  check("the first width is taken as measured", settledWidth(undefined, 641) === 641);
  check("a pixel more is the same width", settledWidth(640, 641) === 640);
  check("a pixel less is the same width", settledWidth(640, 639) === 640);
  check("two pixels is a new width", settledWidth(640, 642) === 642);
  check("a width of nothing before does not hold a real one back", settledWidth(0, 1) === 1);
  {
    // The loop: the frame says 641 and 640 in turn. The width does not follow.
    let held;
    const seen = new Set();
    for (const measured of [641, 640, 641, 640, 641]) {
      held = settledWidth(held, measured);
      seen.add(held);
    }
    check("a measure that goes between two widths settles on one", seen.size === 1);
  }
  {
    // A mail that really grows, a pixel at a time, is not held for ever.
    let held = 600;
    for (const measured of [601, 602, 603, 604]) held = settledWidth(held, measured);
    check("a width that keeps growing is followed", held >= 603);
  }
});
