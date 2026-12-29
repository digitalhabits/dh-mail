/** The walk itself: see mounted-first-connect.test.mjs. */

import assert from "node:assert/strict";

import * as React from "react";
import { createRoot } from "react-dom/client";

import { setMailApiTransport } from "@/lib/mail/api";

import { App } from "../src/App";
import { waitFor as wait } from "./mounted-dom.mjs";

const pass = (line) => console.log(`PASS  ${line}`);
const waitFor = async (test, what) => assert(await wait(test), what);

let endWait = null;
const calls = [];
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    calls.push(cmd);
    if (cmd === "oauth_bind") return 50123;
    if (cmd === "oauth_await_redirect") return new Promise((_, reject) => (endWait = reject));
    if (cmd === "oauth_cancel") endWait?.("receiver unblocked");
    if (cmd === "mail_store_call" && /list/.test(args?.op ?? "")) return [];
    return null;
  },
};
window.open = () => ({});
setMailApiTransport(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));

const button = (words) => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === words);

async function main() {
  try {
    document.body.innerHTML = '<div id="r"></div>';
    createRoot(document.getElementById("r")).render(React.createElement(App));
    await waitFor(() => button("Connect Gmail"), "the first screen offers Gmail");
    assert((document.body.textContent || "").includes("Google shows three boxes. Tick them all."), "said before the browser opens");
    pass("the connect screen says to tick Google's boxes");
    button("Connect Gmail").click();
    await waitFor(() => endWait, "the sign-in waits for the browser");
    await waitFor(() => button("Cancel sign-in"), "and it can be called off");
    assert(!button("Connect Gmail"), "the button waits meanwhile");
    button("Cancel sign-in").click();
    await waitFor(() => button("Connect Gmail") && !button("Connect Gmail").disabled, "the button is back at once");
    assert(calls.includes("oauth_cancel"), "the wait in the shell has ended");
    assert(!button("Cancel sign-in"));
    assert(!(document.body.textContent || "").includes("unblocked"), "a sign-in called off is no error");
    pass("the first sign-in can be called off, and started again");
    process.exit(0);
  } catch (err) {
    console.error("FAIL ", err);
    process.exit(1);
  }
}

void main();
