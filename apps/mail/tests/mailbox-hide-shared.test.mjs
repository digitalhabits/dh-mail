/**
 * The hiding of mailboxes is kept in the mail store, so every copy of the
 * app agrees on it. This is what a copy does with the store's state and its
 * own when it looks.
 */

import { readSharedHide, saveSharedHide, sharedHideStep } from "@/lib/mail/mailbox-hide-shared";
import { setMailStore } from "@/lib/mail/store";

import { check, suite } from "./harness.mjs";

const mine = JSON.stringify({ accounts: { "a@example.org": { autoHidden: true } } });
const theirs = JSON.stringify({ accounts: { "a@example.org": {} } });

suite(async () => {
  check("the store's state wins over this window's", sharedHideStep(theirs, mine) === "take");
  check("the same state twice is left alone", sharedHideStep(mine, mine) === "same");
  check("none in the store yet: this window's goes there", sharedHideStep(null, mine) === "seed");
  check("none anywhere: nothing to do", sharedHideStep(null, null) === "same");
  check("a store state and none here: the store's is taken", sharedHideStep(theirs, null) === "take");

  // A store that answers when the test says so.
  let stored = theirs;
  const waiting = [];
  const later = (run) => new Promise((resolve) => waiting.push(() => resolve(run())));
  const answerAll = async () => {
    while (waiting.length) {
      waiting.shift()();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  setMailStore({
    settings: {
      get: () => later(() => stored),
      set: (_key, value) => later(() => void (stored = value)),
    },
  });

  // A quiet look: the store's state is taken.
  let look = readSharedHide(() => mine);
  await answerAll();
  check("a quiet look takes the store's state", (await look).step === "take");

  // This window saves while the read is on its way: the answer is the
  // older state, and it is not taken.
  look = readSharedHide(() => mine);
  saveSharedHide(mine);
  waiting.shift()(); // the read answers first, with the old state
  check("a save during the read: the old answer is not taken", (await look).step === "busy");

  // The save is still not answered: a new look waits too.
  look = readSharedHide(() => mine);
  waiting.pop()(); // this read answers; the save has not
  check("a save not answered yet: not taken", (await look).step === "busy");

  // The save has landed: the two agree.
  await answerAll();
  look = readSharedHide(() => mine);
  await answerAll();
  check("after the save lands, the two are the same", (await look).step === "same", (await look).step);

  // Overlapping saves serialize and coalesce so the latest write always wins.
  const first = JSON.stringify({ accounts: { "a@example.org": { autoHidden: true } } });
  const second = JSON.stringify({ accounts: { "a@example.org": { autoHidden: true }, "b@example.org": { autoHidden: true } } });
  const third = JSON.stringify({ accounts: { "a@example.org": {}, "b@example.org": {} } });
  saveSharedHide(first);
  saveSharedHide(second);
  saveSharedHide(third);
  look = readSharedHide(() => third);
  waiting.pop()(); // read finishes while saves are still in flight
  check("overlapping saves keep reads busy", (await look).step === "busy");
  await answerAll();
  check("coalesced overlapping saves leave the latest state in the store", stored === third, stored);

  // A read error is reported as "error", never as "seed" (empty store).
  setMailStore({
    settings: {
      get: () => Promise.reject(new Error("store unavailable")),
      set: () => Promise.resolve(),
    },
  });
  const failed = await readSharedHide(() => mine);
  check("a store read error does not trigger seed", failed.step === "error" && failed.shared === null, failed.step);
});
