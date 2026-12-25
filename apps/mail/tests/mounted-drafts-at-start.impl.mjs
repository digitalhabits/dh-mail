/** The walk — see mounted-drafts-at-start.test.mjs. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { useDraftsAtStart } from "@/components/mail/use-mail-compose";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let asked = 0;
const refresh = () => void (asked += 1);
function Page({ showing }) {
  useDraftsAtStart(showing, refresh);
  return null;
}
const root = createRoot(document.body.appendChild(document.createElement("div")));
const show = async (showing) => {
  root.render(React.createElement(Page, { showing }));
  await sleep(30);
};

async function main() {
  await show(false);
  assert.equal(asked, 0);
  console.log("PASS  nothing is asked before the mailboxes are known, or on another list");
  await show(true);
  assert.equal(asked, 1);
  console.log("PASS  the drafts are asked for when the page opens on Drafts");
  await show(false);
  await show(true);
  assert.equal(asked, 1);
  console.log("PASS  and once: after that a press on Drafts asks");
  root.unmount();
  process.exit(0);
}

main().catch((err) => {
  console.error("the walk failed:", err);
  process.exit(1);
});
