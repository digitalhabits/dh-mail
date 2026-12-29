/** The walk itself: see mounted-quit-after-send.test.mjs. Fixtures invented. */

import assert from "node:assert/strict";

import { bringBackHeldSends, detachedSendOps, runSendLaunch } from "@/components/mail/send-launch";
import { setMailApiTransport } from "@/lib/mail/api";
import { recipientsFromEmails } from "@/lib/mail/contact-list-types";
import { getDraft, threadDraftKey } from "@/lib/mail/local-drafts";
import { idbHandoverRows } from "@/lib/mail/send-handover-store";

import { waitFor as wait } from "./mounted-dom.mjs";
import { installStores } from "./mounted-handover-stores.mjs";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (test, what) => assert(await wait(test), what);
const { handoverRows } = installStores();

const ACCOUNT = "ulla@aavang.example";
/** Each count the shell was told of, oldest first. */
const counts = [];
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd === "set_pending_mail_writes") counts.push(args.count);
    return null;
  },
};
let closing = null;
window.__TAURI__ = {
  event: {
    listen: async (name, handler) => {
      if (name === "mail-app-closing") closing = handler;
      return () => {};
    },
  },
};

const sends = [];
let answer = () => {};
setMailApiTransport(async (path, init) => {
  if (path === "/api/mail/send") {
    sends.push(JSON.parse(String(init.body)));
    await new Promise((r) => (answer = r));
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
});

const launch = (id, words) => ({
  account: ACCOUNT,
  threadId: `thread-${id}`,
  localId: `local-${id}`,
  bubble: null,
  quoteMessageId: null,
  original: null,
  later: null,
  readableAttachments: [],
  entry: {
    status: "sending",
    mode: "reply",
    reply: words,
    subject: "The bench",
    toList: recipientsFromEmails(["viggo@torvet.example"]),
    ccList: [],
    showCc: false,
    editRecipients: false,
    includeSignature: false,
    fromAccount: ACCOUNT,
    request: { account: ACCOUNT, to: ["viggo@torvet.example"], cc: [], subject: "The bench", body: words },
  },
});

async function main() {
  try {
    runSendLaunch(launch("1", "I have a brush."), detachedSendOps);
    assert.equal(counts.at(-1), 1, "the shell knows at once that a message is held");
    assert.equal(sends.length, 0, "and nothing has gone");
    await waitFor(() => handoverRows.get("held:local-1")?.payload, "the message is kept in the store");
    pass("a message that counts down is held, and kept");

    closing();
    await waitFor(() => sends.length === 1, "the message goes when the app closes");
    assert.equal(sends[0].body, "I have a brush.");
    await sleep(500);
    assert.equal(counts.at(-1), 1, "the shell still waits: the send has no answer yet");
    answer();
    await waitFor(() => counts.at(-1) === 0, "and is let go after the answer");
    assert(!counts.slice(1, -1).includes(0), `never in between: ${counts}`);
    pass("closing the app sends it at once, and the shell waits for the answer");

    await waitFor(() => handoverRows.get("held:local-1").payload === null, "the kept copy is gone");
    assert.equal(await bringBackHeldSends(Date.now() + 60_000), 0);
    pass("a message that went does not come back");

    // The app stops here: the count never ends.
    const rows = idbHandoverRows();
    await rows.update("held:local-2", () => ({ id: "held:local-2", state: "held", at: Date.now(), payload: launch("2", "It needs paint.") }));
    assert.equal(await bringBackHeldSends(), 0, "a young one can be a window that counts now");
    assert.equal(await bringBackHeldSends(Date.now() + 11_000), 1);
    const draft = await getDraft(threadDraftKey(ACCOUNT, "thread-2"));
    assert.equal(draft?.body, "It needs paint.");
    assert.equal(await bringBackHeldSends(Date.now() + 12_000), 0, "once");
    pass("one that a crash cut off is a draft in its conversation, once");

    // The sign-in has run out, and the reader quits: the send fails while the
    // app closes. A pane shows that as a red bubble, which goes with the app.
    runSendLaunch(launch("3", "Bring the ladder."), { ...detachedSendOps, dispatch: async () => {} });
    await waitFor(() => handoverRows.get("held:local-3")?.payload, "the message is kept in the store");
    closing();
    await waitFor(() => counts.at(-1) === 0, "the app is let go");
    assert(handoverRows.get("held:local-3").payload, "a send that did not go is still kept");
    assert.equal(await bringBackHeldSends(Date.now() + 11_000), 1);
    assert.equal((await getDraft(threadDraftKey(ACCOUNT, "thread-3")))?.body, "Bring the ladder.");
    pass("a send that failed while the app closed is a draft at the next start");
    process.exit(0);
  } catch (err) {
    console.error("FAIL ", err);
    process.exit(1);
  }
}

void main();
