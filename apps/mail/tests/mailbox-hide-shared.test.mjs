/**
 * The hiding of mailboxes is kept in the mail store, so every copy of the
 * app agrees on it. This is what a copy does with the store's state and its
 * own when it looks.
 */

import { sharedHideStep } from "@/lib/mail/mailbox-hide-shared";

import { check, suite } from "./harness.mjs";

const mine = JSON.stringify({ accounts: { "a@example.org": { autoHidden: true } } });
const theirs = JSON.stringify({ accounts: { "a@example.org": {} } });

suite(async () => {
  check("the store's state wins over this window's", sharedHideStep(theirs, mine) === "take");
  check("the same state twice is left alone", sharedHideStep(mine, mine) === "same");
  check("none in the store yet: this window's goes there", sharedHideStep(null, mine) === "seed");
  check("none anywhere: nothing to do", sharedHideStep(null, null) === "same");
  check("a store state and none here: the store's is taken", sharedHideStep(theirs, null) === "take");
});
