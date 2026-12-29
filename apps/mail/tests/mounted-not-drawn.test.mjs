/**
 * A message with a number that is no character is drawn, and a part of the
 * page that does fail takes only itself away. Before 2026-12-29 one such
 * message left an empty window.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-not-drawn.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
