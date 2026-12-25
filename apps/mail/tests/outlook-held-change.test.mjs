/**
 * Send now, Change time and Unschedule on a message that Outlook holds
 * (2026-12-25).
 *
 * Outlook.com refuses a change to a message that was sent with a time:
 * 403 ErrorAccessDenied. All three failed there. The fake mailbox below
 * has that rule. It also counts what is sent: nothing may go twice, and
 * nothing may be lost. fetch is replaced; every word is invented.
 */

import { clearOutlookDeferredSend, rescheduleOutlookDeferredSend, sendOutlookDraftNow } from "@/lib/outlook/send";

import { check, suite } from "./harness.mjs";

const TIME = "SystemTime 0x3FEF";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

let box;
let sent;
let strict;
let fail;
let copies;
const reset = (options = {}) => {
  box = new Map([["held", { words: "Later.", at: "2099-01-01T08:00:00Z", submitted: true }]]);
  sent = [];
  copies = 0;
  strict = options.strict ?? true;
  fail = options.fail ?? (() => null);
};

globalThis.fetch = async (url, init) => {
  const path = decodeURIComponent(new URL(String(url)).pathname).replace("/v1.0/me/messages/", "");
  const [id, verb] = path.split("/");
  const method = init?.method ?? "GET";
  const bad = fail(method, id, verb);
  if (bad) return json({ error: { code: "Bad" } }, bad);
  const message = box.get(id);
  if (!message) return json({ error: { code: "ErrorItemNotFound" } }, 404);
  if (method === "GET") return json({ id });
  if (method === "DELETE") {
    box.delete(id);
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH") {
    if (strict && message.submitted) return json({ error: { code: "ErrorAccessDenied" } }, 403);
    message.at = JSON.parse(init.body).singleValueExtendedProperties.find((p) => p.id === TIME).value;
    return json({ id });
  }
  if (verb === "copy") {
    const copy = `copy${++copies}`;
    box.set(copy, { ...message, submitted: false });
    return json({ id: copy }, 201);
  }
  if (message.at) message.submitted = true;
  else {
    box.delete(id);
    sent.push(message.words);
  }
  return new Response(null, { status: 202 });
};

const state = () => JSON.stringify([...box.values()].map((m) => [m.at, m.submitted]));
const fails = (promise) => promise.then(() => false, () => true);
const later = "2099-02-02T08:00:00.000Z";

suite(async () => {
  reset();
  await sendOutlookDraftNow("t", await clearOutlookDeferredSend("t", "held"));
  check("Send now sends it once, and nothing stays behind", sent.join() === "Later." && box.size === 0, `${sent.join()} ${state()}`);

  reset();
  await rescheduleOutlookDeferredSend("t", "held", later);
  check("Change time holds one message, to the new time", state() === JSON.stringify([[later, true]]), state());

  reset();
  await clearOutlookDeferredSend("t", "held");
  check("Unschedule leaves one draft, with no time", state() === JSON.stringify([[null, false]]), state());

  reset({ strict: false });
  await rescheduleOutlookDeferredSend("t", "held", later);
  check("a server that takes the change gets no copy", copies === 0 && state() === JSON.stringify([[later, true]]), state());

  // Stops half-way.
  const asItWas = JSON.stringify([["2099-01-01T08:00:00Z", true]]);
  reset({ fail: (method, id) => (method === "PATCH" && id === "copy1" ? 400 : null) });
  check("a copy that cannot be changed is taken away", (await fails(clearOutlookDeferredSend("t", "held"))) && state() === asItWas, state());

  reset({ fail: (method, id) => (method === "DELETE" && id === "held" ? 400 : null) });
  check("an original that cannot be deleted stays the only one", (await fails(clearOutlookDeferredSend("t", "held"))) && state() === asItWas, state());

  reset();
  fail = (method, id) => {
    if (method === "PATCH" && id === "copy1") box.delete("held");
    return null;
  };
  check("a message that went meanwhile does not go again", (await fails(clearOutlookDeferredSend("t", "held"))) && box.size === 0 && sent.length === 0, state());

  reset();
  fail = (method, id) => {
    if (method !== "DELETE" || id !== "held") return null;
    box.delete("held");
    return 400;
  };
  await clearOutlookDeferredSend("t", "held");
  check("a delete whose answer is lost does not lose the words", state() === JSON.stringify([[null, false]]), state());

  reset({ fail: (method, id, verb) => (id === "copy1" && verb === "send" ? 400 : null) });
  check("a new time that cannot be handed in leaves an ordinary draft", (await fails(rescheduleOutlookDeferredSend("t", "held", later))) && state() === JSON.stringify([[null, false]]), state());
});
