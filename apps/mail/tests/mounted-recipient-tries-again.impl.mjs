/** The walk — see mounted-recipient-tries-again.test.mjs. */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { RecipientField } from "@/components/mail/RecipientField";
import { invalidateContactsCache, loadContacts } from "@/components/mail/recipient-suggestions";
import { setMailApiTransport } from "@/lib/mail/api";

import { check, suite } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let asked = 0;
let answer = () => new Response('{"error":"no"}', { status: 500 });
setMailApiTransport(async (path) => {
  if (path.split("?")[0] === "/api/mail/contacts") {
    asked += 1;
    return answer();
  }
  return new Response('{"lists":[],"skipped":true}', { status: 200 });
});
const people = (names, complete) =>
  new Response(JSON.stringify({ complete, sources: [], contacts: names.map((n) => ({ email: `${n}@holm.example`, name: `${n} Holm`, recordName: "", source: "history" })) }), { status: 200 });

function Field() {
  const [v, setV] = React.useState([]);
  return React.createElement(RecipientField, { label: "To", values: v, onChange: setV, placeholder: "To", ownAccounts: [] });
}
const input = () => document.querySelector("input[role=combobox]");
const options = () => [...document.querySelectorAll("[role=option]")].map((o) => o.textContent).join(" | ");
const type = async (value) => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input(), value);
  input().dispatchEvent(new window.Event("input", { bubbles: true }));
  await sleep(120);
};

const warned = [];
const warn = console.warn;
console.warn = (...a) => warned.push(a.map(String).join(" "));

suite(async () => {
  document.body.innerHTML = '<div id="r"></div>';
  createRoot(document.getElementById("r")).render(React.createElement(Field));
  await sleep(150);
  input().focus();
  await type("a");
  check("nothing is suggested while the contacts do not load", options() === "", options());
  check("and the log says why", warned.some((w) => /contacts/i.test(w)), warned.join(" | "));
  const before = asked;
  await type("as");
  check("a key press right after does not ask again", asked === before, `${asked} of ${before}`);

  answer = () => people(["asta"], false);
  await sleep(3100);
  await type("ast");
  await sleep(100);
  check("later, typing tries again, and the open field shows them", options().includes("asta Holm"), options());

  // The list came without the team's people: that is asked for again as well.
  answer = () => people(["asta", "asger"], true);
  await sleep(3100);
  await type("as");
  await sleep(100);
  check("so does a list with a part missing", options().includes("asger Holm"), options());
  const done = asked;
  await sleep(3100);
  await type("a");
  check("a whole list is not asked for again", asked === done, `${asked} of ${done}`);

  answer = () => new Response('{"error":"no"}', { status: 500 });
  invalidateContactsCache();
  check("a later failure keeps the list there was", (await loadContacts()).contacts.length === 2);
  console.warn = warn;
});
