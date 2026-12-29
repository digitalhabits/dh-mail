/**
 * A selected picture is part of the text: cut and copy take it, and a drag
 * moves it, with one undo.
 *
 * Mounted against happy-dom, like mounted-editor-keeps. Every fixture is invented.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-picture-in-text.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
