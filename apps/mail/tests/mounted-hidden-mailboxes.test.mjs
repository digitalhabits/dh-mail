/**
 * A schedule hides several accounts at one time. The search must reach all of
 * them, and the search field must count all of them.
 *
 * The list read the hidden accounts when the shown ones changed. The store had
 * saved only the first by then, and the list did not read them again: the
 * field said "1 hidden" with three hidden, and a search missed two accounts.
 *
 * Mounted against happy-dom. Every address is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-hidden-mailboxes.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
