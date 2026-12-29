/** The walk — see mounted-send-opens-next-draft.test.mjs. */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { openDraftAfter } from "@/components/mail/draft-opening";
import { useNextDraftAfterSend } from "@/components/mail/use-next-draft-after-send";

import { check, suite } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = ["a", "b", "c"].map((id) => ({
  id: `compose:${id}`, origin: "here", account: "vera@example.com", threadId: null, subject: id, snippet: "", to: [`${id}@example.org`], updatedAt: null,
}));

suite(async () => {
  let composer = null;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Page({ draftsView }) {
    const [open, setOpen] = React.useState("compose:a");
    const openers = {
      setSelected: () => {},
      setSelectedPersonKey: () => {},
      startCompose: (seed) => setOpen(seed.draftKey),
      closeCompose: () => setOpen(null),
    };
    const next = () => openDraftAfter(rows, (row) => row.id === open, openers);
    composer = { open, setOpen, ...useNextDraftAfterSend(draftsView ? next : null, openers.closeCompose) };
    return null;
  }
  const show = async (draftsView) => {
    root.render(React.createElement(Page, { draftsView }));
    await sleep(30);
  };
  /** What the composer does on Send: it says so, and closes. */
  const send = async () => {
    composer.onSending();
    composer.onClose();
    await sleep(30);
  };

  await show(true);
  await send();
  check("a sent draft opens the one below it", composer.open === "compose:b", composer.open);
  await send();
  check("and again, so many go out one after the other", composer.open === "compose:c", composer.open);
  await send();
  check("the last one opens the one above", composer.open === "compose:b", composer.open);
  composer.onClose();
  await sleep(30);
  check("a close with no send only closes", composer.open === null, String(composer.open));

  composer.setOpen("compose:a");
  await show(false);
  await send();
  check("outside the Drafts view, Send only closes", composer.open === null, String(composer.open));
});
