/**
 * Mail opened on Drafts, the list it was closed on, asks the servers for
 * their drafts. Only a press on Drafts asked, and the drafts from Gmail and
 * Outlook were missing until the reader left the list and came back.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-drafts-at-start.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
