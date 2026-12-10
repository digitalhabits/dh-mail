/**
 * The walk itself — see mounted-sync-key.test.mjs. Fixtures invented.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { MailPage } from "@/components/mail/MailPage";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT = "ulla@aavang.example";

/** How many times the list was asked for. */
let listReads = 0;
setMailApiTransport(async (path) => {
  const url = new URL(path, "http://localhost:3473");
  const p = url.pathname;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  if (p === "/api/mail/threads") {
    listReads += 1;
    return json({ threads: [], nextCursor: null });
  }
  if (p === "/api/mail/drafts") return json({ drafts: [] });
  if (p === "/api/mail/snoozed") return json(url.searchParams.get("countOnly") ? { count: 0 } : { threads: [] });
  if (p === "/api/mail/autoreply") return json({ autoReplies: [] });
  if (p.startsWith("/api/mail/folders")) return json({ folders: [] });
  return json({});
});

/** Press Command+R on `target`. Answers whether the page took the key. */
function pressCmdR(target) {
  const e = new KeyboardEvent("keydown", { key: "r", metaKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e.defaultPrevented;
}

async function main() {
  try {
    document.body.innerHTML = '<div id="root"></div>';
    const root = createRoot(document.getElementById("root"));
    root.render(React.createElement(MailPage, { accounts: [ACCOUNT], viewerId: "sync-key-viewer", ownAddresses: [ACCOUNT] }));
    await sleep(900);

    const before = listReads;
    const taken = pressCmdR(document.body);
    await sleep(400);
    assert(taken, "the page takes the key, so a browser does not load the page again");
    assert(listReads > before, `the list is read again: ${before} -> ${listReads}`);
    pass("Command+R with only the list in view reads the list again");

    const field = document.querySelector("input");
    assert(field, "the page has a field (the search box)");
    const inField = listReads;
    const takenInField = pressCmdR(field);
    await sleep(400);
    assert(!takenInField && listReads === inField, `in a field the key is left alone: ${inField} -> ${listReads}`);
    pass("Command+R in a field does not sync");

    root.unmount();
    process.exit(0);
  } catch (err) {
    console.error("the sync key walk failed:", err);
    process.exit(1);
  }
}

void main();
