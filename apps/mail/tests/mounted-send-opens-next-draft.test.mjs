/**
 * In the Drafts view, Send opens the next draft. A plain close does not.
 *
 * Mounted against happy-dom. Every fixture is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-send-opens-next-draft.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
