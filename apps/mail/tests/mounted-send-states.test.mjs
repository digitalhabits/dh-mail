/**
 * Mounted bubble tests for sending, waiting-for-connection, unconfirmed, and
 * attachment tile display (invented fixtures).
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-send-states.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
