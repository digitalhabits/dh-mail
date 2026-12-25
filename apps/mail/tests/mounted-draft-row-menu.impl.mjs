/** The walk — see mounted-draft-row-menu.test.mjs. Fixtures invented. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { MailDraftsList } from "@/components/mail/MailDraftsList";
import { clickDraftRow, draftRowKey, draftSelectionNow, subscribeDraftSelection } from "@/components/mail/draft-selection-store";
import { useDraftSelection } from "@/components/mail/draft-selection";
import { useDraftRowMenu } from "@/components/mail/use-draft-row-menu";

const h = React.createElement;
const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ACCOUNT = "ulla@aavang.example";
const row = (id, more = {}) => ({
  id: `compose:${id}`, origin: "here", account: ACCOUNT, threadId: null, subject: `Chairs ${id}`,
  snippet: "", to: ["signe@torvet.example"], updatedAt: null, ...more,
});
const ROWS = [row("a"), row("b"), row("c"), row("d"), row("e"), row("x", { id: "g-x", origin: "gmail" })];

const log = [];
let openNow = null;

/** Stands for the composer, which saves its draft as it closes. */
function Composer({ id }) {
  React.useEffect(() => () => void log.push(`saved ${id}`), [id]);
  return null;
}

function View() {
  const [open, setOpen] = React.useState("compose:a");
  openNow = open;
  const selection = useDraftSelection();
  const rows = ROWS.filter((r) => !selection.hidden.has(draftRowKey(r)));
  const { onMenu, menu } = useDraftRowMenu({
    rows,
    openRow: rows.find((r) => r.id === open),
    selectedKeys: selection.keys,
    openers: {
      setSelected: () => {},
      setSelectedPersonKey: () => {},
      startCompose: (seed) => setOpen(seed.draftKey),
      closeCompose: () => setOpen(null),
    },
    refresh: () => {},
    accounts: [ACCOUNT],
    onOpen: (r) => setOpen(r.id),
    onExpand: (r) => log.push(`window ${r.id}`),
  });
  return h(React.Fragment, null,
    h(MailDraftsList, { rows, loading: false, onOpen: () => log.push("opened by a click"), onMenu, openKey: open }),
    menu,
    open ? h(Composer, { key: open, id: open }) : null
  );
}

const items = () => [...document.querySelectorAll("[role=menuitem]")];
const words = () => items().map((b) => b.textContent);
async function rightClick(id) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 });
  document.querySelector(`[data-draft-key="${id}"]`).dispatchEvent(event);
  await sleep(30);
  return event;
}
async function press(word) {
  items().find((b) => b.textContent === word).click();
  await sleep(60);
}

async function main() {
  document.body.innerHTML = '<div id="r"></div>';
  createRoot(document.getElementById("r")).render(h(View));
  await sleep(60);
  subscribeDraftSelection(() => log.push(`hidden ${draftSelectionNow().hidden.size}`));

  const event = await rightClick("compose:b");
  assert(event.defaultPrevented, "the web view's menu is held back");
  assert.deepEqual(words(), ["Open", "Open in its own window", "Discard draft"]);
  assert.equal(openNow, "compose:a", "and nothing opened");
  await press("Open in its own window");
  assert.deepEqual(log, ["window compose:b"]);
  assert.equal(items().length, 0, "the menu closes");
  pass("a right-click on a draft shows its own menu");

  await rightClick("g-x");
  assert.deepEqual(words(), ["Open", "Discard draft"]);
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await sleep(30);
  pass("a draft with no window to open in does not offer one");

  log.length = 0;
  await rightClick("compose:b");
  await press("Discard draft");
  assert.equal(openNow, "compose:a", "the open draft stays open");
  assert(!log.includes("saved compose:a"), "and its composer was left alone");
  assert(draftSelectionNow().hidden.has("here:compose:b"), "the other one went");
  pass("Discard on another row leaves the open draft open");

  log.length = 0;
  await rightClick("compose:a");
  await press("Discard draft");
  assert.equal(openNow, "compose:c", "the next draft opens");
  assert.equal(log[0], "saved compose:a", `the composer closes first: ${log}`);
  assert(log.indexOf("hidden 2") > 0, `and then the draft goes: ${log}`);
  pass("Discard on the open draft closes its composer first");

  const order = () => ROWS.map(draftRowKey);
  clickDraftRow(ROWS[3], { shift: false, toggle: true }, order, null);
  clickDraftRow(ROWS[4], { shift: false, toggle: true }, order, null);
  await sleep(30);
  await rightClick("compose:d");
  assert.deepEqual(words(), ["Discard 2 drafts"]);
  await press("Discard 2 drafts");
  const { hidden, keys } = draftSelectionNow();
  assert(hidden.has("here:compose:d") && hidden.has("here:compose:e"), "both went");
  assert(!hidden.has("here:compose:c"), "and only those");
  assert.equal(keys.size, 0, "the selection is let go of");
  pass("Discard on one of several selected rows takes them all");
  process.exit(0);
}

main().catch((err) => {
  console.error("the draft menu walk failed:", err);
  process.exit(1);
});
