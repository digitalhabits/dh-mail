/**
 * A reply that another program changes shows in the open composer.
 *
 * A program (the drafts folder, or the tool for agents) wrote a reply to
 * the draft store while the thread was open. The composer had read the
 * store when it opened and did not read it again. So the person did not
 * see the new words, and at the next change of thread the composer saved
 * its old words over them. Now the composer hears the write
 * (lib/mail/draft-from-outside) and takes the draft, unless the person
 * changed the message. Addresses and words are invented.
 *
 * Mounted: the real composer hooks run in React. The DOM globals must be
 * in place before a component module runs. Thus the walk is imported
 * dynamically from the impl file.
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-draft-from-outside.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
