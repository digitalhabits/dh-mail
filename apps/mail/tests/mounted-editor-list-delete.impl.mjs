/**
 * The walk itself — see mounted-editor-list-delete.test.mjs.
 *
 * Mounts the real RichTextEditor (Quill 2) and dispatches real Delete keydown
 * events at the end of list items and paragraphs. Every fixture is invented.
 */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { RichTextEditor } from "@/components/ui/RichTextEditor";

import { check, suite } from "./harness.mjs";
import { waitFor } from "./mounted-dom.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pressDelete(el) {
  const evt = new window.KeyboardEvent("keydown", {
    key: "Delete",
    code: "Delete",
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(evt);
}

function pressUndo(el) {
  const isMac = /Mac/i.test(navigator.platform);
  const evt = new window.KeyboardEvent("keydown", {
    key: "z",
    code: "KeyZ",
    metaKey: isMac,
    ctrlKey: !isMac,
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(evt);
}

function listItems(el) {
  return [...el.querySelectorAll("li")].map((li) => ({
    kind: li.getAttribute("data-list"),
    text: (li.textContent || "").trim(),
  }));
}

function paragraphs(el) {
  return [...el.querySelectorAll("p")].map((p) => (p.textContent || "").trim());
}

async function mountEditor(defaultValue) {
  document.body.innerHTML = '<div id="r"></div>';
  const handleRef = { current: null };
  const root = createRoot(document.getElementById("r"));
  root.render(
    React.createElement(RichTextEditor, {
      defaultValue,
      handleRef,
      onChange: () => {},
    })
  );
  const editor = await waitFor(() => document.querySelector(".ql-editor"));
  await sleep(100);
  return { root, editor, handleRef };
}

suite(async () => {
  // --- Bullet item followed by a blank line and a plain paragraph ----------
  // Mirrors the reported scenario: pressing Delete once removes the blank line
  // while keeping the bullet; pressing Delete again pulls the text below into
  // the bullet item.
  {
    const initial =
      "<ul><li>First point.</li><li>Second point.</li></ul>" +
      "<p><br></p>" +
      "<p>Follow-up line.</p>";
    const { root, editor, handleRef } = await mountEditor(initial);
    // "First point.\n" = 13 chars; "Second point." = 13 chars -> end is 26.
    editor.focus();
    handleRef.current.setCaret(26);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const itemsAfterFirst = listItems(editor);
    const parasAfterFirst = paragraphs(editor);
    check(
      "first Delete removes the blank line and keeps both bullets",
      itemsAfterFirst.length === 2 &&
        itemsAfterFirst[0].kind === "bullet" &&
        itemsAfterFirst[0].text === "First point." &&
        itemsAfterFirst[1].kind === "bullet" &&
        itemsAfterFirst[1].text === "Second point.",
      JSON.stringify(itemsAfterFirst)
    );
    check(
      "first Delete leaves only the follow-up paragraph below the list",
      parasAfterFirst.length === 1 && parasAfterFirst[0] === "Follow-up line.",
      JSON.stringify(parasAfterFirst)
    );
    check(
      "caret stays at the end of the second bullet",
      handleRef.current.getCaret() === 26,
      String(handleRef.current.getCaret())
    );

    // Undo restores the blank line in a single step.
    pressUndo(editor);
    await sleep(20);
    const parasAfterUndo = paragraphs(editor);
    check(
      "undo restores the blank line while keeping both bullets",
      listItems(editor).length === 2 && parasAfterUndo.length === 2,
      `${listItems(editor).length} items, ${JSON.stringify(parasAfterUndo)}`
    );

    // Forward-delete twice: remove blank line, then pull Follow-up line into bullet.
    handleRef.current.setCaret(26);
    await sleep(20);
    pressDelete(editor);
    await sleep(20);
    pressDelete(editor);
    await sleep(20);

    const itemsAfterSecond = listItems(editor);
    check(
      "second Delete pulls the paragraph below up into the bullet item",
      itemsAfterSecond.length === 2 &&
        itemsAfterSecond[1].kind === "bullet" &&
        itemsAfterSecond[1].text === "Second point.Follow-up line.",
      JSON.stringify(itemsAfterSecond)
    );
    check(
      "no plain paragraphs remain after pulling the text into the list",
      paragraphs(editor).length === 0,
      JSON.stringify(paragraphs(editor))
    );
    root.unmount();
  }

  // --- Ordered list item followed directly by a plain paragraph ------------
  {
    const initial = "<ol><li>Step one.</li></ol><p>Extra note.</p>";
    const { root, editor, handleRef } = await mountEditor(initial);
    editor.focus();
    handleRef.current.setCaret(9);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const items = listItems(editor);
    check(
      "ordered list item keeps numbering when pulling the next paragraph up",
      items.length === 1 &&
        items[0].kind === "ordered" &&
        items[0].text === "Step one.Extra note.",
      JSON.stringify(items)
    );
    root.unmount();
  }

  // --- Plain paragraph followed by a bullet list ---------------------------
  {
    const initial = "<p>Intro.</p><ul><li>Bullet text.</li></ul>";
    const { root, editor, handleRef } = await mountEditor(initial);
    editor.focus();
    handleRef.current.setCaret(6);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const paras = paragraphs(editor);
    check(
      "non-empty plain paragraph pulls bullet text up as a plain paragraph",
      listItems(editor).length === 0 &&
        paras.length === 1 &&
        paras[0] === "Intro.Bullet text.",
      `items=${JSON.stringify(listItems(editor))} paras=${JSON.stringify(paras)}`
    );
    root.unmount();
  }

  // --- Empty plain paragraph above a bullet list ---------------------------
  {
    const initial = "<p><br></p><ul><li>Bullet text.</li></ul>";
    const { root, editor, handleRef } = await mountEditor(initial);
    editor.focus();
    handleRef.current.setCaret(0);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const items = listItems(editor);
    check(
      "empty plain paragraph above a bullet list deletes the blank line and keeps the bullet",
      items.length === 1 &&
        items[0].kind === "bullet" &&
        items[0].text === "Bullet text." &&
        paragraphs(editor).length === 0,
      `items=${JSON.stringify(items)} paras=${JSON.stringify(paragraphs(editor))}`
    );
    root.unmount();
  }

  // --- Empty bullet item above a plain paragraph ---------------------------
  {
    const initial = "<ul><li>First.</li><li><br></li></ul><p>Moved up.</p>";
    const { root, editor, handleRef } = await mountEditor(initial);
    editor.focus();
    // "First.\n" = 7 -> empty second bullet is at index 7.
    handleRef.current.setCaret(7);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const items = listItems(editor);
    check(
      "empty bullet item pulls the paragraph below into itself as a bullet",
      items.length === 2 &&
        items[1].kind === "bullet" &&
        items[1].text === "Moved up.",
      JSON.stringify(items)
    );
    root.unmount();
  }

  // --- Caret at the end of a bold span mid-line does not merge next line ---
  {
    const initial = "<ul><li><strong>Bold</strong> tail.</li></ul><p>Below.</p>";
    const { root, editor, handleRef } = await mountEditor(initial);
    editor.focus();
    // After "Bold" (index 4), before " tail." -> suffix of bold leaf is "",
    // but offset is mid-line so Delete must remove only the space.
    handleRef.current.setCaret(4);
    await sleep(20);

    pressDelete(editor);
    await sleep(20);

    const items = listItems(editor);
    const paras = paragraphs(editor);
    check(
      "Delete after a formatted span mid-line removes only the next character",
      items.length === 1 &&
        items[0].text === "Boldtail." &&
        paras.length === 1 &&
        paras[0] === "Below.",
      `items=${JSON.stringify(items)} paras=${JSON.stringify(paras)}`
    );
    root.unmount();
  }
});
