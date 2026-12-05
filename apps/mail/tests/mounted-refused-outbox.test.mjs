/**
 * Mounted end-to-end check that a permanently refused SMTP 552 send stays
 * shown as a dashed failed bubble even when IMAP syncs a phantom server copy
 * with the same RFC Message-ID (invented fixtures).
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-refused-outbox.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
