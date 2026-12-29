/**
 * The walk itself — see mounted-picture-in-text.test.mjs.
 */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { RichTextEditor } from "@/components/ui/RichTextEditor";
import { moveOps } from "@/components/ui/picture-in-text";

import { check, suite } from "./harness.mjs";
import { waitFor } from "./mounted-dom.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DOT = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** The text with the edit made. "#" is the picture. */
function after(text, ops) {
  if (!ops) return text;
  let at = 0;
  let out = "";
  for (const op of ops) {
    if (op.retain) {
      out += text.slice(at, at + op.retain);
      at += op.retain;
    } else if (op.delete) at += op.delete;
    else out += "#";
  }
  return out + text.slice(at);
}
const picture = { insert: { image: DOT }, attributes: { width: "180" } };
const shape = (el) =>
  [...el.querySelectorAll("p")]
    .map((p) => [...p.childNodes].map((n) => (n.nodeName === "IMG" ? "#" : n.textContent)).join(""))
    .join("|");

function send(el, type, more = {}) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  for (const [k, v] of Object.entries(more)) Object.defineProperty(event, k, { value: v });
  el.dispatchEvent(event);
  return event;
}
function clipboard() {
  const kept = {};
  return { kept, types: [], files: [], setData: (t, v) => (kept[t] = v), getData: (t) => kept[t] ?? "" };
}

suite(async () => {
  check("a picture moves back in the text", after("abc#d", moveOps(3, 1, picture)) === "a#bcd");
  check("and forward", after("a#bcd", moveOps(1, 4, picture)) === "abc#d");
  check("to the start", after("ab#", moveOps(2, 0, picture)) === "#ab");
  check("a drop on its own place is no edit", moveOps(2, 2, picture) === null && moveOps(2, 3, picture) === null);
  check("and it keeps its size", moveOps(3, 1, picture).some((op) => op.attributes?.width === "180"));

  document.body.innerHTML = '<div id="r"></div>';
  createRoot(document.getElementById("r")).render(
    React.createElement(RichTextEditor, {
      defaultValue: `<p>Alpha<img src="${DOT}"></p><p>Beta</p>`,
      handleRef: { current: null },
      onChange: () => {},
    })
  );
  const editor = await waitFor(() => document.querySelector(".ql-editor"));
  await waitFor(() => editor.querySelector("img"));
  await sleep(100);
  check("the message starts with its picture", shape(editor) === "Alpha#|Beta");

  editor.focus();
  editor.querySelector("img").click();
  await sleep(50);
  const copied = clipboard();
  send(editor, "copy", { clipboardData: copied });
  check("copy takes the selected picture", /<img[^>]+src="data:image\/png/.test(copied.kept["text/html"] ?? ""));
  check("and leaves it in the text", shape(editor) === "Alpha#|Beta");

  const cut = clipboard();
  send(editor, "cut", { clipboardData: cut });
  await sleep(50);
  check("cut takes it too", /<img/.test(cut.kept["text/html"] ?? ""));
  check("and it is gone from the text", shape(editor) === "Alpha|Beta");

  // Quill cancels each drag that starts in its text. The picture's own must get through.
  document.body.innerHTML = '<div id="r"></div>';
  createRoot(document.getElementById("r")).render(
    React.createElement(RichTextEditor, {
      defaultValue: `<p>Alpha<img src="${DOT}"></p><p>Beta</p>`,
      handleRef: { current: null },
      onChange: () => {},
    })
  );
  const second = await waitFor(() => document.querySelector(".ql-editor"));
  const img = await waitFor(() => second.querySelector("img"));
  await sleep(100);
  const start = send(img, "dragstart", { dataTransfer: { effectAllowed: "" }, clientX: 0, clientY: 0 });
  check("a picture can be dragged", start.defaultPrevented === false);
  send(img, "dragend");
});
