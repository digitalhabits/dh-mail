/** The walk — see mounted-hidden-mailboxes.test.mjs. */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { useHiddenMailboxes } from "@/components/mail/use-hidden-mailboxes";
import { setMailApiTransport } from "@/lib/mail/api";
import { setMailboxInMailTab } from "@/lib/mail/mailbox-visibility";
import { setMailStore } from "@/lib/mail/store";

import { check, suite } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORK = ["team@crew.example", "vera@crew.example", "vera@uni.example"];
const HOME = "vera@home.example";
const store = new Map([...WORK, HOME].map((email) => [email, true]));
/** The store saves one account after the other. */
let saving = Promise.resolve();
setMailApiTransport(async (path, init) => {
  if (!path.startsWith("/api/gmail/accounts")) return new Response('{"accounts":[]}', { status: 200 });
  if (init?.method === "PATCH") {
    const { email, inMailTab } = JSON.parse(init.body);
    saving = saving.then(async () => {
      await sleep(email === WORK[0] ? 0 : 60);
      store.set(email, inMailTab);
    });
    await saving;
    return new Response('{"success":true}', { status: 200 });
  }
  return new Response(JSON.stringify({ accounts: [...store].map(([email, inMailTab]) => ({ email, inMailTab })) }), { status: 200 });
});

suite(async () => {
  setMailStore({ accounts: { exists: async (provider) => provider === "gmail" } });
  let hidden = [];
  let lists = 0;
  let show;
  function Probe() {
    const [shown, setShown] = React.useState([...WORK, HOME].sort().join(","));
    show = setShown;
    const now = useHiddenMailboxes(shown);
    React.useEffect(() => void (lists += 1), [now]);
    hidden = now;
    return null;
  }
  createRoot(document.body.appendChild(document.createElement("div"))).render(React.createElement(Probe));
  await sleep(60);
  check("nothing is hidden at first", hidden.length === 0, hidden.join(","));

  // Six o'clock: the page drops all three at once, and the store saves them.
  const saves = WORK.map((email) => setMailboxInMailTab(email, false));
  await sleep(20);
  show(HOME);
  await Promise.all(saves);
  await sleep(80);
  check("all three accounts are known as hidden", hidden.length === 3, hidden.join(","));

  const before = lists;
  await setMailboxInMailTab(WORK[0], false);
  await sleep(60);
  check("a save that changes nothing keeps the same list", lists === before, `${lists - before}`);

  await setMailboxInMailTab(WORK[2], true);
  await sleep(60);
  check("one shown again leaves the list", hidden.join(",") === WORK.slice(0, 2).join(","), hidden.join(","));
});
