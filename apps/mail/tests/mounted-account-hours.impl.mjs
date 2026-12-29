/** The walk itself: see mounted-account-hours.test.mjs. Every fixture is invented. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { MailPage } from "@/components/mail/MailPage";
import { setMailApiTransport } from "@/lib/mail/api";
import { OPEN_MAIL_ACCOUNTS_EVENT } from "@/lib/mail/open-mail-accounts-menu";
import { MAILBOX_HIDE_KEY } from "@/lib/mail/storage-keys";

import { waitFor as wait } from "./mounted-dom.mjs";

const pass = (line) => console.log(`PASS  ${line}`);
const waitFor = async (test, what) => assert(await wait(test), what);
const ONE = "ulla@aavang.example";
const TWO = "ulla@sangkor.example";

let connected = [ONE];
setMailApiTransport(async (path) => {
  const p = new URL(path, "http://localhost:3473").pathname;
  const json = (body) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  if (p === "/api/gmail/accounts") {
    return json({
      accounts: connected.map((email) => ({ email, clerkUserId: null, lastSyncedAt: null, lastSyncError: null, inMailTab: true })),
    });
  }
  if (p === "/api/outlook/accounts") return json({ accounts: [] });
  if (p === "/api/mail/threads") return json({ threads: [], nextCursor: null });
  return json({});
});

const press = (el) => {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
  }
};
const arrow = () => document.querySelector("[data-tab-menu]")?.closest("button");
const allTab = () => document.querySelector('button[title="All mailboxes"]');
const menu = () => document.querySelector("[data-mail-mark-menu]");
const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
const change = (email) => document.querySelector(`button[aria-label="change hours: ${email}"]`);

let root = null;
function mount(accounts) {
  root?.unmount();
  connected = accounts;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root"));
  root.render(React.createElement(MailPage, { accounts, viewerId: "hours-viewer", ownAddresses: accounts }));
}

async function main() {
  try {
    mount([ONE]);
    await waitFor(arrow, "one mailbox has a tab, with an arrow");
    assert(!allTab(), "and no All beside it");
    press(arrow());
    await waitFor(menu, "one press opens its menu");
    assert(/New mail/.test(menu().textContent) && /Schedule/i.test(menu().textContent), "with pausing and the schedule");
    escape();
    await waitFor(() => !menu(), "Escape closes it");
    pass("one mailbox has its own tab, and one press opens its hours");

    localStorage.setItem(
      MAILBOX_HIDE_KEY,
      JSON.stringify({ accounts: { [TWO]: { hours: [{ start: "09:00", end: "17:00", days: [0, 1, 2, 3, 4] }] } } })
    );
    mount([ONE, TWO]);
    await waitFor(() => document.body.textContent.includes("All"), "two mailboxes");
    assert(!arrow(), "with two, the tabs are as they were");
    window.dispatchEvent(new CustomEvent(OPEN_MAIL_ACCOUNTS_EVENT, { detail: "accounts" }));
    await waitFor(() => change(ONE) && change(TWO), "each account in Settings has change hours");
    const support = document.querySelector('a[href="https://digitalhabits.org/support"]');
    assert.equal(support?.textContent, "Support the Centre for Digital Habits", "the foot has the support link");
    const line = change(TWO).parentElement.textContent;
    assert(line.includes("Shown always, except 09:00 – 17:00 weekdays"), line);
    assert(line.includes("New mail all day, every day"), line);
    press(change(TWO));
    await waitFor(menu, "change hours opens the menu of the tab");
    escape();
    await waitFor(() => !menu(), "Escape closes the menu");
    assert(change(TWO), "and leaves Settings open");
    pass("in Settings, each account says its hours and opens the same menu");
    process.exit(0);
  } catch (err) {
    console.error("the hours walk failed:", err);
    process.exit(1);
  }
}

void main();
