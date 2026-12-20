/**
 * Mounted regression tests for useMailboxHide + useMailAccountsState.
 * All addresses and domains are RFC 2606 fixtures.
 */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";
import { useMailAccountsState } from "@/components/mail/use-mail-accounts";
import { useMailboxHide } from "@/components/mail/use-mailbox-hide";
import { MAILBOX_HIDE_KEY } from "@/lib/mail/storage-keys";
import { setMailStore } from "@/lib/mail/store";
import { onMailRefresh, useMailRouter } from "../src/seams/mail-router";

import { waitFor } from "./mounted-dom.mjs";

const pass = (line) => console.log(`PASS  ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAIN = "main@aavang.example";
const TEAM = "team@aavang.example";
const WORK = "work@aavang.example";
const ALL = [MAIN, TEAM, WORK];

/** Build a 1-hour hidden window that already ended at least 2 hours ago today. */
function pastWindow(now = new Date()) {
  const endMin = (now.getHours() * 60 + now.getMinutes() - 120 + 1440) % 1440;
  const startMin = (endMin - 60 + 1440) % 1440;
  const fmt = (m) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return [{ start: fmt(startMin), end: fmt(endMin), days: [0, 1, 2, 3, 4, 5, 6] }];
}

/** Build an active hidden window surrounding `now` (-1h .. +2h). */
function activeWindow(now = new Date()) {
  const startMin = (now.getHours() * 60 + now.getMinutes() - 60 + 1440) % 1440;
  const endMin = (now.getHours() * 60 + now.getMinutes() + 120) % 1440;
  const fmt = (m) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return [{ start: fmt(startMin), end: fmt(endMin), days: [0, 1, 2, 3, 4, 5, 6] }];
}

// Simulated SQLite state.
const dbInMailTab = new Map([
  [MAIN, true],
  [TEAM, false],
  [WORK, false],
]);
let dbSharedHide = null;
const patchDelays = new Map();
const failPatch = new Set();

setMailStore({
  accounts: {
    exists: async (provider, email) => provider === "gmail" && dbInMailTab.has(email.toLowerCase()),
  },
  settings: {
    get: async () => dbSharedHide,
    set: async (_key, value) => {
      dbSharedHide = value;
    },
  },
});

setMailApiTransport(async (path, init) => {
  const url = new URL(path, "http://localhost:3473");
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (url.pathname === "/api/gmail/accounts") {
    if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const email = String(body.email ?? "").toLowerCase();
      const delay = patchDelays.get(email) ?? 0;
      if (delay > 0) await sleep(delay);
      if (failPatch.has(email)) return json({ error: "Store busy" }, 500);
      dbInMailTab.set(email, Boolean(body.inMailTab));
      return json({ ok: true, success: true });
    }
    return json({
      accounts: ALL.map((email) => ({ email, inMailTab: dbInMailTab.get(email) === true })),
    });
  }
  if (url.pathname === "/api/outlook/accounts" || url.pathname === "/api/exchange/accounts") {
    return json({ accounts: [] });
  }
  return json({});
});

const storedHide = () => JSON.parse(window.localStorage.getItem(MAILBOX_HIDE_KEY) ?? "null");

let latest = null;
let bumpHostRender = null;
let reloadHostAccounts = null;

function Harness() {
  const [hostAccounts, setHostAccounts] = React.useState(() =>
    ALL.filter((e) => dbInMailTab.get(e))
  );
  const [, setTick] = React.useState(0);
  bumpHostRender = () => setTick((n) => n + 1);
  reloadHostAccounts = () => {
    // Mimics App.tsx's async load() triggered by router.refresh().
    void sleep(15).then(() => {
      setHostAccounts(ALL.filter((e) => dbInMailTab.get(e)));
    });
  };
  React.useEffect(() => onMailRefresh(() => reloadHostAccounts()), []);

  // Pass a fresh array copy on every render, as an un-memoized host would.
  const accountsState = useMailAccountsState([...hostAccounts]);
  const onShown = React.useCallback(
    (email) => accountsState.setMailboxScopeEmails([email]),
    [accountsState.setMailboxScopeEmails]
  );
  const hide = useMailboxHide({
    visible: accountsState.accountEmails,
    onVisibilityChange: accountsState.onMailboxVisibilityChange,
    onShown,
  });
  latest = {
    visible: accountsState.accountEmails,
    scope: accountsState.mailboxScopeEmails,
    setScope: accountsState.setMailboxScopeEmails,
    hide,
  };
  return React.createElement("div", null, accountsState.accountEmails.join(","));
}

async function main() {
  try {
    // 1. useMailRouter returns a stable reference.
    assert.strictEqual(useMailRouter(), useMailRouter(), "useMailRouter returns a stable object");
    pass("useMailRouter returns a stable object reference");

    // 2. Two mailboxes ending their schedule together while the host re-renders
    //    with stale accounts and staggered PATCH latency.
    const ended = pastWindow();
    const initial = JSON.stringify({
      accounts: {
        [TEAM]: { hours: ended, autoHidden: true },
        [WORK]: { hours: ended, autoHidden: true },
      },
    });
    window.localStorage.clear();
    window.localStorage.setItem(MAILBOX_HIDE_KEY, initial);
    dbSharedHide = initial;
    dbInMailTab.set(MAIN, true);
    dbInMailTab.set(TEAM, false);
    dbInMailTab.set(WORK, false);
    patchDelays.set(TEAM, 25);
    patchDelays.set(WORK, 70);

    document.body.innerHTML = '<div id="root"></div>';
    const root = createRoot(document.getElementById("root"));
    root.render(React.createElement(Harness));

    // Hammer parent re-renders while the staggered PATCH calls are in flight.
    const churn = setInterval(() => bumpHostRender?.(), 10);
    await waitFor(
      () =>
        dbInMailTab.get(TEAM) === true &&
        dbInMailTab.get(WORK) === true &&
        latest?.visible.includes(TEAM) &&
        latest?.visible.includes(WORK),
      4000
    );
    await sleep(150);
    clearInterval(churn);

    assert.equal(dbInMailTab.get(TEAM), true, "team stays shown in the store");
    assert.equal(dbInMailTab.get(WORK), true, "work stays shown in the store");
    assert(latest.visible.includes(TEAM) && latest.visible.includes(WORK), `both stay visible: ${latest.visible.join(", ")}`);
    assert.equal(latest.hide.hidden.length, 0, `none stay hidden: ${latest.hide.hidden.join(", ")}`);
    assert.equal(storedHide()?.accounts?.[TEAM]?.byHandUntil, undefined, `team has no byHandUntil: ${JSON.stringify(storedHide())}`);
    assert.equal(storedHide()?.accounts?.[WORK]?.byHandUntil, undefined, `work has no byHandUntil: ${JSON.stringify(storedHide())}`);
    assert.equal(storedHide()?.accounts?.[TEAM]?.autoHidden, undefined, "team autoHidden is cleared");
    assert.equal(storedHide()?.accounts?.[WORK]?.autoHidden, undefined, "work autoHidden is cleared");
    pass("two mailboxes unhiding together survive staggered writes and host re-renders without byHandUntil");

    root.unmount();
    await sleep(30);

    // 3. Another copy of the app already showed TEAM and cleared autoHidden in the
    //    shared store while this window still has stale visible/hidden state:
    //    pulling shared state must NOT stamp byHandUntil.
    window.localStorage.clear();
    const staleLocal = JSON.stringify({
      accounts: {
        [TEAM]: { hours: ended, autoHidden: true },
      },
    });
    const remoteShown = JSON.stringify({
      accounts: {
        [TEAM]: { hours: ended },
      },
    });
    window.localStorage.setItem(MAILBOX_HIDE_KEY, staleLocal);
    dbSharedHide = remoteShown;
    // Store already says TEAM is shown; mount simulates this window starting with stale hidden state.
    dbInMailTab.set(MAIN, true);
    dbInMailTab.set(TEAM, true);
    dbInMailTab.set(WORK, true);
    patchDelays.clear();

    const root2 = createRoot(document.getElementById("root"));
    root2.render(React.createElement(Harness));
    await sleep(150);
    assert.equal(storedHide()?.accounts?.[TEAM]?.byHandUntil, undefined, `cross-window show must not set byHandUntil: ${JSON.stringify(storedHide())}`);
    assert.equal(dbInMailTab.get(TEAM), true, "cross-window show stays shown");
    pass("pulling shared state after another copy showed a mailbox never sets byHandUntil");

    root2.unmount();
    await sleep(30);

    // 4. showNow failing to write inMailTab keeps autoHidden intact instead of
    //    stranding the mailbox as hidden by hand.
    const active = activeWindow();
    const activeState = JSON.stringify({
      accounts: {
        [TEAM]: { hours: active, autoHidden: true },
      },
    });
    window.localStorage.clear();
    window.localStorage.setItem(MAILBOX_HIDE_KEY, activeState);
    dbSharedHide = activeState;
    dbInMailTab.set(MAIN, true);
    dbInMailTab.set(TEAM, false);
    dbInMailTab.set(WORK, true);
    failPatch.add(TEAM);

    const root3 = createRoot(document.getElementById("root"));
    root3.render(React.createElement(Harness));
    await waitFor(() => latest?.hide.hidden.includes(TEAM), 2000);
    latest.hide.showNow(TEAM);
    await sleep(120);
    assert.equal(dbInMailTab.get(TEAM), false, "failed showNow leaves store hidden");
    assert.equal(storedHide()?.accounts?.[TEAM]?.autoHidden, true, `failed showNow preserves autoHidden: ${JSON.stringify(storedHide())}`);
    assert.equal(storedHide()?.accounts?.[TEAM]?.shownUntil, undefined, "failed showNow does not set shownUntil");
    assert.equal(storedHide()?.accounts?.[TEAM]?.byHandUntil, undefined, "failed showNow does not set byHandUntil");
    pass("failed showNow preserves autoHidden and does not strand the mailbox");

    // 5. Passing showNow selects the unhidden inbox instead of leaving the
    //    previously selected inbox active.
    failPatch.delete(TEAM);
    latest.setScope([MAIN]);
    await waitFor(() => latest.scope.length === 1 && latest.scope[0] === MAIN, 2000);
    latest.hide.showNow(TEAM);
    await waitFor(
      () =>
        dbInMailTab.get(TEAM) === true &&
        latest.visible.includes(TEAM) &&
        latest.scope.length === 1 &&
        latest.scope[0] === TEAM,
      2000
    );
    pass("showNow selects the newly unhidden mailbox");

    root3.unmount();
    process.exit(0);
  } catch (err) {
    console.error("FAIL ", err);
    process.exit(1);
  }
}

void main();
