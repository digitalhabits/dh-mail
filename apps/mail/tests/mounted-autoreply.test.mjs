/**
 * The auto-reply dialog saves on Save, and asks before it drops a change.
 *
 * Mounted like mounted-smoke, against happy-dom and the transport seam:
 * a change must post nothing until Save; Save must post it and close;
 * leaving with a change not saved must ask first, and Discard must post
 * nothing; a responder switched on with nothing written must post nothing
 * and say why; and edits that leave everything as the provider already
 * holds it must leave Save off.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-autoreply.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
