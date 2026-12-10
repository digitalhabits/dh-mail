/**
 * A draft's words as text with marks (lib/mail/draft-marks).
 *
 * A program that writes drafts gives text. Plain text lost the bold it
 * asked for. A program that read a draft as plain text and wrote it back
 * lost the bold the person had made. So bold, italic and links go both
 * ways as marks, and new text written over a draft keeps the HTML of each
 * paragraph it does not change. Words and addresses are invented.
 */

import { draftFingerprint } from "@/lib/mail/agent-drafts";
import { htmlToMarkedText, markedTextToHtml, mergeMarkedBody, topLevelBlocks } from "@/lib/mail/draft-marks";

import { check, suite } from "./harness.mjs";

suite(async () => {
  // ---- Text to HTML --------------------------------------------------------
  const html = markedTextToHtml("Hi Bo,\n\n- **A quick fix** (about 2 minutes): *soon*.\nSee [the plan](https://havn.example/plan) or https://havn.example/x.");
  check("a line is a paragraph and an empty line is the gap",
    html.startsWith("<p>Hi Bo,</p><p><br></p><p>"), html);
  check("**words** are bold", html.includes("<strong>A quick fix</strong>"), html);
  check("*words* are italic", html.includes("<em>soon</em>"), html);
  check("a link with words keeps both", html.includes('<a href="https://havn.example/plan">the plan</a>'), html);
  check("a bare address is a link, without the full stop after it", html.includes('<a href="https://havn.example/x">https://havn.example/x</a>.'), html);
  check("a sum is not italic", markedTextToHtml("5 * 3 * 2 = 30") === "<p>5 * 3 * 2 = 30</p>", markedTextToHtml("5 * 3 * 2 = 30"));
  check("what could be HTML is text", markedTextToHtml("a <b> & c") === "<p>a &lt;b&gt; &amp; c</p>", markedTextToHtml("a <b> & c"));
  check("a mark inside an address is not read",
    markedTextToHtml("https://havn.example/a*b*c").includes('href="https://havn.example/a*b*c"'), markedTextToHtml("https://havn.example/a*b*c"));

  // ---- HTML to text --------------------------------------------------------
  const editor = '<p>Hi Bo,</p><p><br></p><p>- <strong>A quick fix</strong> (about 2 minutes): <em>soon</em>.</p><p>See <a href="https://havn.example/plan" rel="noopener" target="_blank">the plan</a>. Fish &amp; chips.</p>';
  const text = htmlToMarkedText(editor);
  check("the editor's HTML reads back with its marks",
    text === "Hi Bo,\n\n- **A quick fix** (about 2 minutes): *soon*.\nSee [the plan](https://havn.example/plan). Fish & chips.", JSON.stringify(text));
  check("text to HTML and back is the same text",
    htmlToMarkedText(markedTextToHtml(text)) === text, htmlToMarkedText(markedTextToHtml(text)));
  check("<b> and <i> are the same marks", htmlToMarkedText("<p><b>one</b> <i>two</i></p>") === "**one** *two*");
  check("a space inside a bold run goes outside the mark, or it is not bold when read back",
    htmlToMarkedText("<p><strong>one </strong>two</p>") === "**one** two", htmlToMarkedText("<p><strong>one </strong>two</p>"));
  check("the editor's list gives a line for each item",
    htmlToMarkedText('<ol><li data-list="bullet">peas</li><li data-list="bullet"><strong>beans</strong></li></ol><ol><li data-list="ordered">dig</li><li data-list="ordered">sow</li></ol>')
      === "- peas\n- **beans**\n1. dig\n2. sow");
  check("text that is not HTML is itself", htmlToMarkedText("just words") === "just words");
  check("blocks are the top-level elements, a nested one inside its parent",
    topLevelBlocks('<p>a</p><div><p>b</p><img src="x"></div>tail').length === 3, JSON.stringify(topLevelBlocks('<p>a</p><div><p>b</p><img src="x"></div>tail')));

  // ---- New text over a draft ----------------------------------------------
  const person = '<p>Hi Bo,</p><p><br></p><p style="color: rgb(0, 102, 204);">The <u>blue</u> line stays blue.</p><p>The beans go in May.</p><p><img src="data:image/png;base64,AAAA"></p><p>Ulla</p>';
  const read = htmlToMarkedText(person);
  const edited = read.replace("The beans go in May.", "The beans go in **June**.\nBring a spade.");
  const merged = mergeMarkedBody(person, edited);
  check("a paragraph that did not change keeps its colour and its underline",
    merged.includes('<p style="color: rgb(0, 102, 204);">The <u>blue</u> line stays blue.</p>'), merged);
  check("a picture in a paragraph that did not change stays", merged.includes('<img src="data:image/png;base64,AAAA">'), merged);
  check("the changed paragraph has the new words, and a new line is a new paragraph",
    merged.includes("<p>The beans go in <strong>June</strong>.</p><p>Bring a spade.</p>") && !merged.includes("May"), merged);
  check("the order is the new text's", merged.indexOf("blue") < merged.indexOf("June") && merged.indexOf("spade") < merged.indexOf("Ulla"), merged);
  check("writing back what was read changes nothing", mergeMarkedBody(person, read) === person, mergeMarkedBody(person, read));
  check("a paragraph taken out is gone", !mergeMarkedBody(person, read.replace("\nUlla", "")).includes("Ulla"));
  check("a list that did not change stays a list",
    mergeMarkedBody('<p>Bring:</p><ol><li data-list="bullet">peas</li><li data-list="bullet">beans</li></ol>', "Bring these:\n- peas\n- beans")
      === '<p>Bring these:</p><ol><li data-list="bullet">peas</li><li data-list="bullet">beans</li></ol>');

  // ---- The fingerprint -----------------------------------------------------
  const draft = (body) => ({
    key: "compose:1", kind: "compose", from: "ulla@aavang.example", subject: "Beans", body,
    toList: [{ kind: "email", email: "bo@havn.example" }], ccList: [], bccList: [],
    showCc: false, showBcc: false, includeSignature: true, attachments: [], updatedAt: 1,
  });
  check("a word the person made bold is a change to the draft",
    draftFingerprint(draft("<p>The beans go in May.</p>")) !== draftFingerprint(draft("<p>The <strong>beans</strong> go in May.</p>")));
  check("the editor's own HTML for the same words and marks is not",
    draftFingerprint(draft("<p>The <strong>beans</strong> go in May.</p>")) === draftFingerprint(draft('<p class="x">The <b>beans</b>  go in May.</p>')));
});
