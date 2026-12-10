/**
 * Command+R with only the list in view reads the list again, as the Sync
 * button does. In a field it does not: the key is the field's.
 *
 * Mounted: the real page answers the key. The DOM globals must be in place
 * before a component module runs. Thus the walk is imported dynamically
 * from the impl file. The mailbox is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-sync-key.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
