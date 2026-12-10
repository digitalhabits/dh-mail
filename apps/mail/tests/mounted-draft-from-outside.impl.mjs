/**
 * The walk — see mounted-draft-from-outside.test.mjs.
 */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { useThreadComposer, useThreadComposerState } from "@/components/mail/use-thread-composer";
import { draftFingerprint } from "@/lib/mail/agent-drafts";
import { announceDraftFromOutside } from "@/lib/mail/draft-from-outside";
import { deleteDraft, getDraft, setDraft } from "@/lib/mail/local-drafts";

import { waitFor } from "./mounted-dom.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = false;

let failed = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail == null ? "" : ` — ${detail}`}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The drafts database, kept in a Map. */
{
  const rows = new Map();
  const request = (result) => {
    const req = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const store = {
    get: (key) => request(rows.get(key) ?? undefined),
    getAll: () => request([...rows.values()]),
    put: (value) => request(rows.set(value.key, structuredClone(value))),
    delete: (key) => request(rows.delete(key)),
  };
  globalThis.indexedDB = {
    open: () => {
      const req = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => store,
          transaction: () => ({ objectStore: () => store }),
          close: () => {},
        },
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    },
  };
}

const ACCOUNT = "ulla@aavang.example";
const THREAD = "beans-1";
const KEY = `thread:${ACCOUNT}:${THREAD}`;

const reply = (body) => ({
  key: KEY,
  kind: "thread",
  account: ACCOUNT,
  threadId: THREAD,
  mode: "reply",
  body,
  toList: [{ kind: "email", email: "bo@havn.example" }],
  ccList: [],
  showCc: false,
  editRecipients: false,
  includeSignature: true,
  fromAccount: ACCOUNT,
  replyFocus: false,
  attachments: [],
  updatedAt: Date.now(),
});

/** What the composer holds, for the walk to read and to type into. */
let held = null;

/** The two composer hooks as the pane calls them, with an empty file strip. */
function Composer({ replyFloating }) {
  const composer = useThreadComposerState(ACCOUNT);
  const [files, setFiles] = React.useState([]);
  const replaceAttachments = React.useCallback((next) => setFiles(next), []);
  const clearAttachments = React.useCallback(() => setFiles([]), []);
  useThreadComposer(composer, {
    account: ACCOUNT,
    threadId: THREAD,
    thread: null,
    replyFloating,
    attachItems: files,
    replaceAttachments,
    clearAttachments,
  });
  held = composer;
  return null;
}

async function mount(props = {}) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  root.render(React.createElement(Composer, props));
  await sleep(30);
  return () => {
    root.unmount();
    el.remove();
  };
}

/** A program changes the stored reply, as the request for an update does. */
async function writeFromOutside(body) {
  const old = await getDraft(KEY);
  const next = { ...reply(body), updatedAt: Date.now() };
  await setDraft(next);
  announceDraftFromOutside({ key: KEY, draft: next, was: old ? draftFingerprint(old) : null });
}

async function main() {
  // ---- An open reply takes the change ------------------------------------
  await setDraft(reply("<p>The beans go in May.</p>"));
  let unmount = await mount();
  await waitFor(() => held?.mode === "reply");
  check("the stored reply is in the composer", held.reply.includes("beans"), held.reply);
  // The composer writes an opened draft back. Wait for that save.
  await sleep(500);

  await writeFromOutside("<p>The peas go in June.</p>");
  await waitFor(() => held.reply.includes("peas")).catch(() => {});
  check("a change from outside shows in the open composer", held.reply.includes("peas"), held.reply);
  const editorBefore = held.editorKey;
  await writeFromOutside("<p>The kale goes in July.</p>");
  await waitFor(() => held.reply.includes("kale")).catch(() => {});
  check("a second change shows too, in a new editor", held.reply.includes("kale") && held.editorKey !== editorBefore, held.reply);

  unmount();
  await sleep(30);
  check("the composer's last save keeps the new words, not the old ones",
    (await getDraft(KEY))?.body.includes("kale"), (await getDraft(KEY))?.body);

  // ---- Words the person typed stay ---------------------------------------
  unmount = await mount();
  await waitFor(() => held?.mode === "reply");
  await sleep(500);
  held.setReply("<p>The kale goes in July. And I will bring the spade.</p>");
  await sleep(10);
  // The program still holds the fingerprint of the stored draft, so its write goes in.
  await writeFromOutside("<p>The leeks go in August.</p>");
  await sleep(50);
  check("words the person typed are not written over", held.reply.includes("spade"), held.reply);
  await sleep(500);
  check("and their save keeps the draft theirs", (await getDraft(KEY))?.body.includes("spade"), (await getDraft(KEY))?.body);

  // ---- A delete from outside ---------------------------------------------
  const mine = await getDraft(KEY);
  await deleteDraft(KEY);
  announceDraftFromOutside({ key: KEY, draft: null, was: draftFingerprint(mine) });
  await waitFor(() => held.mode === null).catch(() => {});
  check("a reply deleted from outside shuts the composer that held it unchanged", held.mode === null, String(held.mode));
  await sleep(500);
  check("and it is not saved again", !(await getDraft(KEY)));

  // ---- A new reply for the open thread -----------------------------------
  await writeFromOutside("<p>A new reply about the beans.</p>");
  await waitFor(() => held.mode === "reply").catch(() => {});
  check("a reply made from outside opens in the thread that is open", held.mode === "reply" && held.reply.includes("new reply"), `${held.mode} ${held.reply}`);
  await sleep(500);
  check("and it stays stored", (await getDraft(KEY))?.body.includes("new reply"));
  unmount();
  await sleep(30);

  // ---- The floating card holds the reply ---------------------------------
  unmount = await mount({ replyFloating: true });
  await sleep(50);
  await writeFromOutside("<p>Words for the card.</p>");
  await sleep(50);
  check("the pane does not open a reply that the card holds", held.mode === null, String(held.mode));
  unmount();
  await sleep(30);
  check("and the pane does not save over it", (await getDraft(KEY))?.body.includes("Words for the card"));
}

main()
  .catch((err) => {
    console.error("FAIL ", err?.stack || err);
    failed++;
  })
  .finally(() => process.exit(failed ? 1 : 0));
