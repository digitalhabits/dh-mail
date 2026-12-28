/**
 * A message's HTML made safe, and a reply's quote cut off
 * (lib/mail/email-html.ts).
 *
 * The sanitizer is one of three barriers: the frame's CSP and its sandbox
 * are the others (see EmailHtmlView.tsx). These checks hold the first one to
 * what it promises: no blocked element, no handler, no script link survives
 * it. The known ways past a sanitizer are in email-allowlist.test.mjs. The
 * mail is invented.
 */

import { Window } from "happy-dom";

import { htmlHasRemoteImages, sanitizeEmailHtml, stripQuotedHtml } from "@/lib/mail/email-html";
import { stripQuotedReplies } from "@/lib/email-mime";

import { check, suite } from "./harness.mjs";

// Each function reads the DOM when it is called, not when it is imported.
const win = new Window();
for (const key of ["window", "document", "DOMParser", "Node", "NodeFilter"]) {
  globalThis[key] = key === "window" ? win : win[key];
}

suite(async () => {
  const dirty = [
    "<p>Hej Ulla</p>",
    "<script>alert(1)</script>",
    '<iframe src="https://evil.example/"></iframe>',
    '<object data="x.swf"></object><embed src="x.swf">',
    '<form action="https://evil.example/"><input name="pw"></form>',
    '<img src="https://pics.example/a.png" onerror="alert(2)" onload="alert(3)">',
    '<a href="javascript:alert(4)">click</a>',
    '<a href="  JavaScript:alert(5)">spaced</a>',
    '<a href="vbscript:msgbox(6)">vb</a>',
    '<a href="data:text/html,<script>alert(7)</script>">data</a>',
    '<div onclick="alert(8)" onmouseover="alert(9)">box</div>',
    '<svg><a xlink:href="javascript:alert(10)">s</a></svg>',
  ].join("");
  const out = sanitizeEmailHtml(dirty);
  // Checked on what a browser would build from the result, not on its text:
  // a word like "<script" left inside an attribute value is not a script.
  const doc = new win.DOMParser().parseFromString(out, "text/html");
  const els = [...doc.querySelectorAll("*")];
  const attrs = els.flatMap((el) => [...el.attributes]);
  const unsafe = /^\s*(javascript|vbscript|data:text\/html)/i;

  check("a script is taken out", !doc.querySelector("script"), out);
  check("frames, objects and embeds are taken out", !doc.querySelector("iframe,object,embed,frame,frameset,applet"), out);
  check("a form and its field are taken out", !doc.querySelector("form,input"), out);
  check("no on… handler survives", !attrs.some((a) => /^on/i.test(a.name)), out);
  check(
    "no link or source points at javascript:, vbscript: or data:text/html, spaced or in capitals",
    !attrs.some((a) => unsafe.test(a.value)),
    out
  );
  check("the words of the message stay", out.includes("Hej Ulla") && out.includes("box"), out);
  check("a picture stays, without its handlers", /<img[^>]+src="https:\/\/pics\.example\/a\.png"/.test(out), out);

  // Only the body is shown, so a style block in <head> does not reach the
  // reader. A link that it styled must still look like a link.
  const button = '<a class="button" href="https://verify.example/x">Confirm address</a>';
  const css = "<style>.button{color:white;background:#07d}</style>";
  const lost = sanitizeEmailHtml(`<html><head>${css}</head><body><p>Hi</p>${button}</body></html>`);
  check("a link styled only from <head> is painted as a link", lost.includes("data-dh-plain"), lost);
  const kept = sanitizeEmailHtml(`<html><head></head><body>${css}${button}</body></html>`);
  check("a link styled from the body keeps the sender's style", !kept.includes("data-dh-plain"), kept);
  const inline = sanitizeEmailHtml(
    `<html><head>${css}</head><body><a class="button" style="color:#fff" href="https://verify.example/x">Go</a></body></html>`
  );
  check("a link with its own inline colour keeps it", !inline.includes("data-dh-plain"), inline);

  // Sent from Mail before the editor stopped it: the writing box's own size.
  const leaked = sanitizeEmailHtml(
    '<p>One <span style="font-family: var(--mail-text-font,inherit); font-size: var(--mail-text-size,17px);">two</span> ' +
      '<b style="color:red; font-size: var(--mail-text-size, 17px)">three</b></p>'
  );
  check("the writing box's own font does not show in a message", !leaked.includes("--mail-text"), leaked);
  check("the writer's colour beside it stays", /<b style="color:\s*red\b/.test(leaked), leaked);

  const escaped = sanitizeEmailHtml('<a href="data:text/html,&lt;b&gt;hi&lt;/b&gt;">d</a>');
  check("a data:text/html link written the usual way is dropped", !/data:text\/html/i.test(escaped), escaped);

  const linked = sanitizeEmailHtml('<p>See <a href="https://aavang.example/plan">the plan</a></p>');
  check("a safe link keeps where it goes", linked.includes("https://aavang.example/plan"), linked);
  check("and is marked as a link for the reader", /role="link"/.test(linked), linked);

  const bare = sanitizeEmailHtml("<p>Agenda at https://aavang.example/agenda today</p>");
  check("a bare address in the text becomes a link", /aavang\.example\/agenda/.test(bare) && /(href|data-dh-href)=/.test(bare), bare);

  const cid = sanitizeEmailHtml('<img src="cid:logo@x"><img src="cid:gone@x">', { "logo@x": "data:image/png;base64,AAAA" });
  check("an inline picture takes the data the server found for it", cid.includes("data:image/png;base64,AAAA"), cid);
  check("an inline picture that did not come is dropped", !cid.includes("cid:gone"), cid);

  check("a remote picture is seen", htmlHasRemoteImages('<img src="https://pics.example/a.png">'));
  check("a remote background is seen", htmlHasRemoteImages('<td style="background:url(https://pics.example/b.png)">'));
  check("an inline picture is not remote", !htmlHasRemoteImages('<img src="data:image/png;base64,AAAA">'));

  const reply = [
    "<div>Thursday works for me.</div>",
    "<div>On Tue, 3 Mar 2026, Tea Aavang wrote:</div>",
    "<blockquote><div>Can we move choir to Thursday?</div></blockquote>",
  ].join("");
  const cut = stripQuotedHtml(reply);
  check("a reply's quote is cut off", cut.hadQuote && !cut.html.includes("Can we move choir"), cut.html);
  check("with the line that introduced it", !cut.html.includes("wrote:"), cut.html);
  check("and the reply stays", cut.html.includes("Thursday works for me."), cut.html);

  const gmail = stripQuotedHtml('<div>Yes.</div><div class="gmail_quote"><div>Earlier words</div></div>');
  check("Gmail's quote box is cut off", gmail.hadQuote && !gmail.html.includes("Earlier words"), gmail.html);

  const header = stripQuotedHtml(
    "<div>Fine by me.</div><div>From: Tea Aavang<br>\nSent: Monday<br>\nSubject: Choir</div><div>Old text</div>"
  );
  check("a pasted From: and Subject: header starts the quote", header.hadQuote && !header.html.includes("Old text"), header.html);

  // Lines split by <br> alone, with nothing between the tag and the next
  // label: the text runs "MondaySubject:", and the label must still count.
  const tight = stripQuotedHtml(
    "<div>Fine by me.</div><div><b>From:</b> Tea Aavang<br><b>Sent:</b> Monday<br><b>Subject:</b> Choir</div><div>Old text</div>"
  );
  check("a pasted header with <br> and no space between its lines starts the quote", tight.hadQuote && !tight.html.includes("Old text"), tight.html);

  const forward = stripQuotedHtml("<blockquote><div>Only the quote</div></blockquote>");
  check("a message that is only a quote is kept whole", forward.html.includes("Only the quote"), forward.html);

  const plain = stripQuotedHtml("<p>No quote here.</p>");
  check("a message with no quote is left alone", !plain.hadQuote && plain.html === "<p>No quote here.</p>", plain.html);

  // A forward, read: the forwarded mail is the message, and only the history
  // inside it folds away. Shaped as Gmail sends one, with a signature above.
  const gmailForward = [
    '<div dir="ltr"><div>Alma Holm</div><div>Head of Things</div><br>',
    '<div class="gmail_quote gmail_quote_container">',
    '<div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>From: Bo Dam &lt;bo@example.org&gt;<br>Date: 17 Sep<br>Subject: Re: Plans<br>To: alma@example.org</div><br>',
    '<div dir="ltr">Did you have a chance to look at this one?</div><br>',
    '<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Wed, 9 Sep, Bo Dam wrote:</div>',
    '<blockquote class="gmail_quote"><div>The first thoughts.</div></blockquote></div>',
    "</div></div>",
  ].join("");
  const read = stripQuotedHtml(gmailForward, { keepForwarded: true });
  check("a forward shows the forwarded mail", read.html.includes("Did you have a chance") && read.html.includes("Forwarded message"), read.html);
  check("and folds the history inside it", read.hadQuote && !read.html.includes("The first thoughts"), read.html);
  check("with the signature above it kept", read.html.includes("Head of Things"));
  const cutForReply = stripQuotedHtml(gmailForward);
  check("a reply still cuts at the forward", !cutForReply.html.includes("Did you have a chance"), cutForReply.html);

  // As this app sends one: a header div of its own, then the mail.
  const ours = stripQuotedHtml(
    '<p>See below.</p><div style="font-size:13px"><b>---------- Forwarded message ----------</b><br>From: Bo Dam<br>Subject: Plans</div><div>The forwarded words.</div>',
    { keepForwarded: true }
  );
  check("one of ours shows whole, with nothing to fold", !ours.hadQuote && ours.html.includes("The forwarded words"), ours.html);

  // A list closed, and its items going on bare after it, as some senders'
  // HTML does: drawn as bullets in the margin, with no indent.
  const orphans = new win.DOMParser().parseFromString(
    sanitizeEmailHtml(
      "<div><ul><li>Inside a list</li></ul><p>Then words.</p></div><li>First bare</li> <li>Second bare</li><p>After.</p>"
    ),
    "text/html"
  );
  // A content id with a "%" that is not encoding: the message still shows.
  const oddCid = sanitizeEmailHtml(
    '<p>Hej</p><img src="cid:image%1@mail.example"><img src="cid:logo%402@mail.example">',
    { "image%1@mail.example": "data:image/png;base64,AAAA", "logo@2@mail.example": "data:image/png;base64,BBBB" }
  );
  check(
    "a content id that cannot be decoded is used as written",
    oddCid.includes("data:image/png;base64,AAAA"),
    oddCid
  );
  check("and one that can be is decoded as before", oddCid.includes("data:image/png;base64,BBBB"), oddCid);

  const unlisted = [...orphans.querySelectorAll("li")].filter((li) => !li.parentElement?.closest("ul, ol"));
  check("list items with no list are put in one", unlisted.length === 0, orphans.body.innerHTML);
  check(
    "side by side, they share one list, and the words after stay outside it",
    orphans.querySelectorAll("ul").length === 2 &&
      orphans.querySelectorAll("ul")[1].querySelectorAll("li").length === 2 &&
      orphans.querySelectorAll("ul")[1].nextElementSibling?.textContent === "After.",
    orphans.body.innerHTML
  );

  // Polish Outlook reply header (Od: / Wysłano: / Do: / Temat:) inside one block.
  const polishOneBlock = stripQuotedHtml(
    "<div>Dear colleagues, here is the proposal.</div>" +
      "<div><p><b>Od:</b> Jan Kowalski &lt;jan@example.org&gt;<br>" +
      "<b>Wysłano:</b> Monday, 9 Nov 2026 10:00<br>" +
      "<b>Do:</b> Team &lt;team@example.org&gt;<br>" +
      "<b>Temat:</b> Previous call</p></div>" +
      "<div><p>Earlier Polish thread body</p></div>"
  );
  check(
    "Polish Outlook Od:/Temat: header starts the quote",
    polishOneBlock.hadQuote &&
      polishOneBlock.html.includes("here is the proposal") &&
      !polishOneBlock.html.includes("Earlier Polish thread body"),
    polishOneBlock.html
  );

  // Polish Outlook header lines placed in separate sibling <p> elements.
  const polishSiblingBlocks = stripQuotedHtml(
    "<div>" +
      "<p>Dear colleagues, here is the proposal.</p>" +
      "<p><b>Od:</b> Jan Kowalski &lt;jan@example.org&gt;</p>" +
      "<p><b>Wysłano:</b> Monday, 9 Nov 2026 10:00</p>" +
      "<p><b>Do:</b> Team &lt;team@example.org&gt;</p>" +
      "<p><b>Temat:</b> Previous call</p>" +
      "<p>Earlier Polish thread body</p>" +
      "</div>"
  );
  check(
    "Polish Od:/Temat: headers split across sibling paragraphs start the quote",
    polishSiblingBlocks.hadQuote &&
      polishSiblingBlocks.html.includes("here is the proposal") &&
      !polishSiblingBlocks.html.includes("Earlier Polish thread body"),
    polishSiblingBlocks.html
  );

  // Polish attribution line above a blockquote.
  const polishWrote = stripQuotedHtml(
    "<div>Thanks for the update.</div>" +
      "<div>Dnia 9 lis 2026 Jan Kowalski napisał(a):</div>" +
      "<blockquote><div>Old Polish note</div></blockquote>"
  );
  check(
    "Polish napisał(a): attribution line folds with its blockquote",
    polishWrote.hadQuote &&
      polishWrote.html.includes("Thanks for the update") &&
      !polishWrote.html.includes("napisał") &&
      !polishWrote.html.includes("Old Polish note"),
    polishWrote.html
  );

  // Swedish Från:/Ämne: header (non-ASCII start of Subject label).
  const swedishHeader = stripQuotedHtml(
    "<div>Ses imorgon.</div><div><b>Från:</b> Bo Lind<br><b>Ämne:</b> Möte</div><div>Tidigare text</div>"
  );
  check(
    "Swedish Från:/Ämne: header starts the quote",
    swedishHeader.hadQuote && !swedishHeader.html.includes("Tidigare text"),
    swedishHeader.html
  );

  // Plain-text sibling strips Polish Od:/Temat: header too.
  const polishPlain = stripQuotedReplies(
    "Dear colleagues, here is the note.\n\nOd: Jan Kowalski <jan@example.org>\nWysłano: Monday\nTemat: Call\nOld body"
  );
  check(
    "stripQuotedReplies cuts Polish Od:/Temat: headers",
    polishPlain === "Dear colleagues, here is the note.",
    polishPlain
  );

  // Orphaned #appendonsend in a newly composed / re-sent message must not fold the body.
  const orphanAppend = stripQuotedHtml(
    "<div><p>Dear all,</p><div id=\"appendonsend\"></div><p>Here are the photos from Friday with a working link.</p></div>"
  );
  check(
    "an orphaned #appendonsend with prose after it does not fold the message",
    !orphanAppend.hadQuote && orphanAppend.html.includes("working link"),
    orphanAppend.html
  );

  // A real Outlook reply with #appendonsend followed by <hr> and #divRplyFwdMsg still folds.
  const realOutlookReply = stripQuotedHtml(
    '<div><p>Sounds great, see you then.</p><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Bo</div><p>Original message</p></div>'
  );
  check(
    "a real Outlook reply with #appendonsend and <hr> still folds the quoted history",
    realOutlookReply.hadQuote &&
      realOutlookReply.html.includes("Sounds great") &&
      !realOutlookReply.html.includes("Original message"),
    realOutlookReply.html
  );
});
