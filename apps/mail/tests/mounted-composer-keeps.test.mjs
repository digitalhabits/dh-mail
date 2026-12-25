/**
 * What the reply composer keeps, and what it lets go of.
 *
 * A blind copy belongs to one reply. It stayed in the closed composer, went
 * on the next reply in the thread, and was not shown. Words belong to the
 * writer: Forward, and a second press of Reply, threw a written reply away
 * with its stored draft, and did not ask. And an edited scheduled reply that
 * was sent, taken back and sent again forgot the original: both went.
 *
 * The DOM globals must be in place before a component module runs. Thus the
 * page is imported dynamically from the impl file.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-composer-keeps.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
