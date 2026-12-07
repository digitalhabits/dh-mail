/**
 * Pasted mail drops font, size, color and highlight; reopened own mail does not
 * stamp inline font-size onto body text.
 *
 * Mounted against happy-dom. Every fixture is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-editor-paste-styles.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
