/**
 * The walk itself — see mounted-editor-paste-styles.test.mjs.
 */

import * as React from "react";
import { createRoot } from "react-dom/client";

import { RichTextEditor } from "@/components/ui/RichTextEditor";
import { dropOwnInkForEditing } from "@/lib/mail/editor-html";
import { bodyWrapperStyle } from "@/lib/mail/text-style";

import { check, suite } from "./harness.mjs";
import { waitFor } from "./mounted-dom.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mountEditor(defaultValue, onChange = () => {}) {
  document.body.innerHTML = '<div id="r"></div>';
  const handleRef = { current: null };
  const root = createRoot(document.getElementById("r"));
  root.render(
    React.createElement(RichTextEditor, {
      defaultValue,
      handleRef,
      onChange,
    })
  );
  const editor = await waitFor(() => document.querySelector(".ql-editor"));
  await sleep(100);
  return { root, editor, handleRef };
}

suite(async () => {
  // --- Pasting styled HTML from another email ------------------------------
  {
    const { root, editor, handleRef } = await mountEditor("<p>Opening line.</p>");
    editor.focus();
    handleRef.current.setCaret(13);
    await sleep(20);

    const pastedHtml =
      '<ul><li><span style="font-family: Verdana, sans-serif; font-size: 16px; color: rgb(20, 40, 80); background-color: yellow;">' +
      'Pasted <strong>bold</strong> and <a href="https://notes.example.org/p">link</a>.' +
      "</span></li></ul>";
    const paste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        types: ["text/html", "text/plain"],
        getData: (type) => (type === "text/html" ? pastedHtml : "Pasted bold and link."),
      },
    });
    editor.dispatchEvent(paste);
    await sleep(100);

    const html = editor.innerHTML;
    check("pasted text arrives", html.includes("Pasted"), html);
    check("pasted bold stays", html.includes("<strong>bold</strong>"), html);
    check("pasted link stays", html.includes('href="https://notes.example.org/p"'), html);
    check("pasted font-family is stripped", !/font-family\s*:/i.test(html), html);
    check("pasted font-size is stripped", !/font-size\s*:/i.test(html), html);
    check("pasted color is stripped", !/\bcolor\s*:/i.test(html), html);
    check("pasted background is stripped", !/background/i.test(html), html);
    root.unmount();
  }

  // --- Reopening our own wrapped email does not stamp inline size or font --
  {
    const wrapped =
      `<div style="${bodyWrapperStyle({ font: "aptos", size: 12 })}">` +
      "<ul><li>First point.</li><li>Second point.</li></ul>" +
      "</div>";
    const cleaned = dropOwnInkForEditing(wrapped);
    const { root, editor } = await mountEditor(cleaned);
    const html = editor.innerHTML;
    check(
      "reopened own email carries no inline font-size",
      !/font-size\s*:/i.test(html),
      html
    );
    check(
      "reopened own email carries no inline font-family",
      !/font-family\s*:/i.test(html),
      html
    );
    check(
      "reopened own email keeps its list items",
      editor.querySelectorAll("li").length === 2,
      html
    );
    root.unmount();
  }

  // --- A font from the editor's own stylesheet ------------------------------
  // WebKit writes it on the words it moves when it joins two lines.
  const LEAK = "font-family: var(--mail-text-font, inherit); font-size: var(--mail-text-size, 17px);";
  {
    const { root, editor } = await mountEditor(
      `<p>A <span style="${LEAK}">saved</span> <span style="font-size: 18pt">big</span> draft.</p>`
    );
    check("a draft that has it opens without it", !editor.innerHTML.includes("var("), editor.innerHTML);
    check("and a size the writer chose stays", /font-size:\s*18pt/.test(editor.innerHTML), editor.innerHTML);
    root.unmount();
  }
  {
    let last = "";
    const { root, editor } = await mountEditor("<p>One item</p>", (html) => (last = html));
    const span = document.createElement("span");
    span.setAttribute("style", LEAK);
    span.textContent = " and more";
    editor.querySelector("p").append(span);
    await waitFor(() => last.includes("and more"));
    await sleep(50);
    check("words the browser stamps with it lose it", !editor.innerHTML.includes("var("), editor.innerHTML);
    check("and what is saved does not have it", last.includes("and more") && !last.includes("var("), last);
    root.unmount();
  }
});
