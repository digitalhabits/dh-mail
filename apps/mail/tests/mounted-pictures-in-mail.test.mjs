/**
 * A picture in a message is in the mail that goes out.
 *
 * A picture on a line of its own has no words beside it. Until 2026-12-25
 * the step that makes the mail's HTML read such a line as an empty one, and
 * the picture was gone. Nothing said so. The other suites did not see it:
 * that step needs a DOM, and they run without one.
 *
 * This suite has a DOM. It reads the HTML step, and then one message for
 * each provider, as it leaves the app.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-pictures-in-mail.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
