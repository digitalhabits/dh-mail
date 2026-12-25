/**
 * The right-click menu of a row in the Drafts view, mounted against
 * happy-dom with invented drafts (2026-12-22). The rows had none, and the
 * web view showed its own.
 *
 * - A right-click shows Open, a window of its own and Discard, and not the
 *   web view's menu. It does not open the draft.
 * - A draft at the provider with no thread offers no window.
 * - Discard on the open draft closes its composer before the draft goes: a
 *   composer saves as it closes, and would bring the draft back.
 * - Discard on another row leaves the open draft open.
 * - On one of several selected rows, Discard takes them all.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-draft-row-menu.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
