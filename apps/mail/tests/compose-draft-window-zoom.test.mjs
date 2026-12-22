/**
 * The text-size button (Aa) stays clickable in a popped-out draft window.
 *
 * ComposeDraftWindow places an overlay ReaderWindowStrip across the top of the
 * window so the reader can drag the window by its top edge. That strip sits at
 * z-20. If ComposeView renders ZoomTextSize in the normal stacking flow, the
 * strip intercepts clicks on Aa and turns them into window drags.
 */

import { join } from "node:path";

import { check, suite } from "./harness.mjs";
import { readSource } from "./mail-page-source.mjs";

const MAIL = join(process.cwd(), "../../products/mail/packages/mail");
const src = (path) => readSource(join(MAIL, path));

suite(async () => {
  const draftWindow = src("components/mail/ComposeDraftWindow.tsx");
  const strip = src("components/mail/reader-window-strip.tsx");
  const compose = src("components/mail/ComposeView.tsx");

  check(
    "ComposeDraftWindow renders the overlay drag strip",
    draftWindow.includes("<ReaderWindowStrip overlay />")
  );
  check(
    "the overlay drag strip sits at z-20",
    strip.includes("absolute inset-x-0 top-0 z-20")
  );
  check(
    "ComposeView lifts ZoomTextSize above z-20 so clicks on Aa reach the button",
    /<div className="relative z-30">\s*<ZoomTextSize\b/.test(compose)
  );
});
