/**
 * What an open composer does with a draft that another program wrote
 * (lib/mail/draft-from-outside).
 *
 * The composer takes the new draft only when it holds nothing the person
 * changed. If it took it always, a program could write over words the
 * person had just typed. If it took it never, the new words did not show,
 * and the composer's next save put the old ones back. Addresses and words
 * are invented.
 */

import { draftFingerprint } from "@/lib/mail/agent-drafts";
import { announceDraftFromOutside, onDraftFromOutside, whatToDoWith } from "@/lib/mail/draft-from-outside";

import { check, suite } from "./harness.mjs";

function reply(over = {}) {
  return {
    key: "thread:ulla@aavang.example:t1",
    kind: "thread",
    account: "ulla@aavang.example",
    threadId: "t1",
    mode: "reply",
    body: "<p>The beans go in May.</p>",
    toList: [{ kind: "email", email: "bo@havn.example" }],
    ccList: [],
    showCc: false,
    editRecipients: false,
    includeSignature: true,
    fromAccount: "ulla@aavang.example",
    replyFocus: false,
    attachments: [],
    updatedAt: 1,
    ...over,
  };
}

suite(async () => {
  const stored = reply();
  const was = draftFingerprint(stored);
  const next = reply({ body: "<p>The peas go in June.</p>" });

  check("a composer that holds the stored words takes the new ones",
    whatToDoWith(stored, { key: stored.key, draft: next, was }) === "take");
  check("the editor's own HTML for the same words is no change by the person",
    whatToDoWith(reply({ body: "<div>The beans go in May.</div><div><br></div>" }), { key: stored.key, draft: next, was }) === "take");
  check("words the person typed are not written over",
    whatToDoWith(reply({ body: "<p>The beans go in May. And the kale.</p>" }), { key: stored.key, draft: next, was }) === "leave");
  check("a recipient the person added is a change too",
    whatToDoWith(reply({ ccList: [{ kind: "email", email: "ida@havn.example" }] }), { key: stored.key, draft: next, was }) === "leave");

  check("a new reply opens in a closed or empty composer",
    whatToDoWith(null, { key: stored.key, draft: next, was: null }) === "take");
  check("a new reply does not open over words the person holds",
    whatToDoWith(stored, { key: stored.key, draft: next, was: null }) === "leave");
  check("a draft that is stored but not open here is open in another place, and stays there",
    whatToDoWith(null, { key: stored.key, draft: next, was }) === "leave");

  check("a deleted draft shuts the composer that holds it unchanged",
    whatToDoWith(stored, { key: stored.key, draft: null, was }) === "close");
  check("a deleted draft does not shut a composer the person typed in",
    whatToDoWith(reply({ body: "<p>Mine now.</p>" }), { key: stored.key, draft: null, was }) === "leave");

  // Only the composer of that draft hears it, and only until it stops.
  const heard = [];
  let key = stored.key;
  const stop = onDraftFromOutside(() => key, (change) => heard.push(change.draft?.body ?? null));
  announceDraftFromOutside({ key: "thread:ulla@aavang.example:other", draft: next, was });
  check("a write to another draft is not heard", heard.length === 0);
  announceDraftFromOutside({ key: stored.key, draft: next, was });
  check("a write to this draft is heard", heard.length === 1 && heard[0] === next.body);
  key = "compose:new-key";
  announceDraftFromOutside({ key: stored.key, draft: next, was });
  check("the key is read at the time of the write", heard.length === 1);
  stop();
  announceDraftFromOutside({ key: "compose:new-key", draft: next, was });
  check("after it stops, nothing is heard", heard.length === 1);
});
