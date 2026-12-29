/**
 * Quit, or a crash, in the seconds between Send and the send.
 *
 * The app closed at once, and the reply was gone: nothing had been asked of
 * anybody, and the draft went when the composer closed (2026-12-29). Now
 * the shell is told that something is held, the message goes at once when
 * the app closes, and one that a crash cut off comes back as a draft.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-quit-after-send.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
