/**
 * The walk itself — see mounted-autoreply.test.mjs. Fixtures invented,
 * as every fixture here must be.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { announceAutoReplyChanged } from "@/lib/mail/autoreply-changed";
import { AutoReplyDialog } from "@/components/mail/AutoReplyDialog";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const posts = [];
/** How long a save takes, and how many run at once. */
let postDelay = 0;
let inFlight = 0;
let mostInFlight = 0;
const WRITTEN = {
  account: "ulla@aavang.example",
  provider: "gmail",
  subjectSupported: true,
  enabled: false,
  subject: "Away",
  bodyHtml: "<p>Back on Monday.</p>",
  restrictToContacts: false,
  startTime: null,
  endTime: null,
  needsReconnect: false,
};
const BLANK = {
  ...WRITTEN,
  account: "tea@aavang.example",
  subject: "",
  bodyHtml: "",
};
const saved = new Map([
  [WRITTEN.account, WRITTEN],
  [BLANK.account, BLANK],
]);
setMailApiTransport(async (path, init) => {
  const json = (b) => new Response(JSON.stringify(b), { status: 200 });
  if (path.startsWith("/api/mail/autoreply")) {
    if (init?.method === "POST") {
      const body = JSON.parse(init.body);
      posts.push(body);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await sleep(postDelay);
      inFlight -= 1;
      const next = { ...saved.get(body.account), ...body };
      saved.set(body.account, next);
      return json({ autoReply: next });
    }
    return json({ autoReplies: [...saved.values()] });
  }
  return json({});
});

const toggle = () =>
  [...document.querySelectorAll("[role=switch],input[type=checkbox]")][0];
const tabFor = (re) =>
  [...document.querySelectorAll("button")].find((b) => re.test(b.title || ""));
const buttonNamed = (name) =>
  [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === name);
const escape = () =>
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
let closed = 0;

async function main() {
  try {
    document.body.innerHTML = '<div id="r"></div>';
    const root = createRoot(document.getElementById("r"));
    root.render(
      React.createElement(AutoReplyDialog, {
        open: true,
        onClose: () => closed++,
        onSaved: () => {},
      })
    );
    await sleep(600);

    // With two mailboxes the dialog opens on All, as the list does, and
    // says that the two replies differ now.
    const allTab = buttonNamed("All");
    assert(allTab && allTab.getAttribute("aria-pressed") === "true", "the dialog opens on All");
    assert(/different replies/.test(document.body.textContent || ""), "the note says the replies differ");
    assert(/Auto-reply on all accounts/.test(document.body.textContent || ""));
    assert(!/save by themselves/.test(document.body.textContent || ""), "no autosave line");
    assert(buttonNamed("Save").disabled, "Save waits for a change");
    pass("with several mailboxes, the dialog opens on All, and says the replies differ");

    tabFor(new RegExp(WRITTEN.account)).click();
    await sleep(300);
    toggle().click();
    await sleep(800);
    assert.equal(posts.length, 0, "a change waits for Save");
    assert(!buttonNamed("Save").disabled, "and Save is ready");
    buttonNamed("Save").click();
    await sleep(300);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].enabled, true);
    assert.equal(posts[0].account, WRITTEN.account);
    assert.equal(closed, 1, "Save closes the dialog");
    pass("a change waits for Save, and Save writes it and closes");

    // Back where it started: nothing to save.
    toggle().click();
    await sleep(50);
    toggle().click();
    await sleep(100);
    assert(buttonNamed("Save").disabled, "a change that changes nothing leaves Save off");
    escape();
    await sleep(100);
    assert.equal(closed, 2, "and Escape leaves without a question");
    pass("with nothing changed, Save is off and Escape just closes");

    // A change not saved: leaving asks first.
    toggle().click();
    await sleep(100);
    escape();
    await sleep(100);
    assert(/Discard your changes\?/.test(document.body.textContent || ""), "leaving asks");
    assert.equal(closed, 2, "and does not close yet");
    buttonNamed("Keep editing").click();
    await sleep(100);
    assert(!/Discard your changes\?/.test(document.body.textContent || ""));
    assert.equal(closed, 2);
    [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Close").click();
    await sleep(100);
    assert(/Discard your changes\?/.test(document.body.textContent || ""), "the cross asks too");
    escape();
    await sleep(100);
    assert(!/Discard your changes\?/.test(document.body.textContent || ""), "Escape answers the question, not the dialog");
    assert.equal(closed, 2);
    buttonNamed("Cancel").click();
    await sleep(100);
    buttonNamed("Discard changes").click();
    await sleep(100);
    assert.equal(closed, 3, "Discard closes");
    assert.equal(posts.length, 1, "and saves nothing");
    pass("leaving with a change not saved asks: keep editing, or discard");

    // The change is still in the form (the parent never closed it): undo it.
    toggle().click();
    await sleep(100);
    assert(buttonNamed("Save").disabled);

    tabFor(new RegExp(BLANK.account)).click();
    await sleep(300);
    toggle().click();
    await sleep(100);
    buttonNamed("Save").click();
    await sleep(300);
    assert.equal(posts.length, 1, "no post for an empty responder");
    assert(/write|skriv/i.test(document.body.textContent || ""), "the wait is named");
    assert.equal(closed, 3, "and the dialog stays open");
    pass("switched on with nothing written, Save says why and saves nothing");
    toggle().click();
    await sleep(100);

    // All: one change sets the same whole reply on both mailboxes.
    buttonNamed("All").click();
    await sleep(300);
    const before = posts.length;
    const contactsBox = [...document.querySelectorAll("input[type=checkbox]")].find((i) => /Contacts/.test(i.parentElement?.textContent || ""));
    contactsBox.click();
    await sleep(100);
    buttonNamed("Save").click();
    await sleep(400);
    const fresh = posts.slice(before);
    assert.deepEqual(fresh.map((p) => p.account).sort(), [BLANK.account, WRITTEN.account].sort(), JSON.stringify(fresh));
    assert(fresh.every((p) => p.bodyHtml === fresh[0].bodyHtml && p.restrictToContacts === true), "the same reply on both");
    assert(!/different replies/.test(document.body.textContent || ""), "and the note is gone");
    pass("a change on All sets the same reply on every mailbox, and the note goes");

    // Use for: the All tab can set some mailboxes and leave others out.
    const useFor = (account) =>
      [...document.querySelectorAll("button[aria-pressed]")].find((b) => b.getAttribute("aria-label") === account);
    assert.equal(useFor(WRITTEN.account)?.getAttribute("aria-pressed"), "true", "every mailbox starts ticked");
    assert.equal(useFor(BLANK.account)?.getAttribute("aria-pressed"), "true");
    useFor(BLANK.account).click();
    await sleep(100);
    assert.equal(useFor(BLANK.account).getAttribute("aria-pressed"), "false");
    assert(new RegExp(`Auto-reply on ${WRITTEN.account}`).test(document.body.textContent || ""), "the switch names the one mailbox");
    assert.deepEqual(JSON.parse(window.localStorage.getItem("redd-plan-mail-autoreply-left-out")), [BLANK.account], "the choice is kept");
    useFor(WRITTEN.account).click();
    await sleep(100);
    assert.equal(useFor(WRITTEN.account).getAttribute("aria-pressed"), "true", "the last mailbox stays ticked");
    const leftOutBefore = posts.length;
    [...document.querySelectorAll("input[type=checkbox]")].find((i) => /Contacts/.test(i.parentElement?.textContent || "")).click();
    await sleep(100);
    assert(/Saves to ulla/.test(document.body.textContent || ""), "the footer says where Save writes");
    buttonNamed("Save").click();
    await sleep(400);
    const onlyOne = posts.slice(leftOutBefore);
    assert.deepEqual(onlyOne.map((p) => p.account), [WRITTEN.account], JSON.stringify(onlyOne));
    assert.equal(onlyOne[0].restrictToContacts, false);
    assert.equal(saved.get(BLANK.account).restrictToContacts, true, "the mailbox left out keeps its reply");
    pass("Use for on the All tab: an unticked mailbox is left out of Save, and the choice is kept");

    // Ticked again, it takes the All reply: a change for Save.
    useFor(BLANK.account).click();
    await sleep(100);
    assert.deepEqual(JSON.parse(window.localStorage.getItem("redd-plan-mail-autoreply-left-out")), []);
    assert(!buttonNamed("Save").disabled, "a mailbox ticked again takes the All reply");
    buttonNamed("Save").click();
    await sleep(400);
    assert.equal(posts.at(-1).account, BLANK.account);
    assert.equal(posts.at(-1).restrictToContacts, false);
    pass("a mailbox ticked again takes the All reply on Save");

    // Changed somewhere else while the dialog is open: the tab shows the new
    // reply at once, and the dialog does not post it back.
    tabFor(new RegExp(WRITTEN.account)).click();
    await sleep(300);
    const quiet = posts.length;
    const elsewhere = { ...saved.get(WRITTEN.account), enabled: true, bodyHtml: "<p>Teaching in Leith all week.</p>" };
    saved.set(WRITTEN.account, elsewhere);
    announceAutoReplyChanged(elsewhere);
    await sleep(900);
    assert(/Teaching in Leith/.test(document.body.textContent || ""), "the new words show");
    assert.equal(toggle().getAttribute("aria-checked") ?? String(toggle().checked), "true", "and the switch is on");
    assert.equal(posts.length, quiet, "nothing posted back");
    pass("a reply changed elsewhere shows in the open dialog, with no post");

    // Opened from Settings, it has a way back to Settings; opened from
    // anywhere else, only the cross.
    const backButton = () =>
      [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Back");
    assert(!backButton(), "no way back when nothing opened it from Settings");
    let wentBack = 0;
    root.render(
      React.createElement(AutoReplyDialog, {
        open: true,
        onClose: () => closed++,
        onBack: () => wentBack++,
        onSaved: () => {},
      })
    );
    await sleep(200);
    assert(/Settings/.test(backButton()?.textContent || ""), "the way back says Settings");
    backButton().click();
    await sleep(50);
    assert.equal(wentBack, 1, "and goes back");
    pass("opened from Settings, the dialog goes back to Settings");

    root.unmount();
    process.exit(0);
  } catch (err) {
    console.error("the auto-reply walk failed:", err);
    console.error("posts so far:", JSON.stringify(posts));
    process.exit(1);
  }
}

void main();
