/**
 * Mounted regression tests for mailbox-hide schedule-end races, showNow
 * failure rollback, cross-window shared-hide updates, and router stability.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-mailbox-hide-races.impl.mjs").catch((err) => {
  console.error("the mounted mailbox-hide suite could not start:", err);
  process.exit(1);
});
