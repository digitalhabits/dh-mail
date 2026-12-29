/**
 * An address field whose contacts did not load tries again as the reader types.
 *
 * Mounted against happy-dom. Every fixture is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-recipient-tries-again.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
