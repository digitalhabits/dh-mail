/**
 * An account's hours can be reached: from its tab when it is the only
 * mailbox, and from its line in Settings, Accounts.
 *
 * With one mailbox there were no tabs, so its owner had no way to hide it or
 * to pause new mail (2026-12-29).
 *
 * The DOM globals must be in place before a component module runs. Thus the
 * page is imported dynamically from the impl file.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-account-hours.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
