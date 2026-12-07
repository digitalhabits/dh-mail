/**
 * Pressing Delete at the end of a list item keeps its list format.
 *
 * Mounted against happy-dom, like mounted-editor-keeps. Every fixture is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-editor-list-delete.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
