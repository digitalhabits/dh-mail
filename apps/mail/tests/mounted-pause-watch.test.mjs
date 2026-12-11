/**
 * Watched threads receive replies inside a paused inbox while unwatched
 * threads stay held back.
 *
 * Runs `usePausedWatchedThreads` in happy-dom with a fake transport for
 * `/api/mail/thread` and `/api/mail/threads`, covering both an existing
 * watched thread and a pending watch from a newly sent message. All mail
 * here is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-pause-watch.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
