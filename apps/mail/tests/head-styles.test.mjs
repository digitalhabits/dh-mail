/**
 * The styles from a message's `<head>`, for the reading frame only
 * (lib/mail/head-styles.ts and lib/mail/email-html.ts).
 *
 * Every address and every word here is invented.
 */

import { Window } from "happy-dom";

import { sanitizeEmailHtml } from "@/lib/mail/email-html";
import { headStylesForFrame } from "@/lib/mail/head-styles";
import { rewriteRemoteImagesThroughProxy } from "@/lib/mail/image-proxy";

import { check, suite } from "./harness.mjs";

const win = new Window();
for (const key of ["window", "document", "DOMParser", "Node", "NodeFilter"]) {
  globalThis[key] = key === "window" ? win : win[key];
}

const css = (...blocks) => headStylesForFrame(blocks).css;
const mail = (style, body) => `<html><head><style>${style}</style></head><body>${body}</body></html>`;
const read = (html) => sanitizeEmailHtml(html, undefined, { headStyles: true });
const button = '<a class="button" href="https://verify.example/x">Confirm address</a>';

suite(async () => {
  // ---- What comes through ---------------------------------------------------
  const shown = read(mail(".button{background:#07d;color:white}", button));
  check("a button keeps its style when the message is read", shown.includes(".button{background:#07d;color:white}"), shown);
  check("and is not painted as a plain link", !shown.includes("data-dh-plain"), shown);
  check("only the reading frame asks for it", !sanitizeEmailHtml(mail(".button{color:white}", button)).includes("<style"));

  const sized = read(mail(".button{padding:4px}", button));
  check("a class with no colour leaves the link a link", sized.includes("data-dh-plain"), sized);
  const narrow = read(mail("@media (max-width:480px){.button{color:white}}", button));
  check("a colour for narrow screens only does not dress the link", narrow.includes("data-dh-plain"), narrow);
  const all = read(mail("a{color:#07d}", '<a href="https://x.example">here</a>'));
  check("a rule for every link dresses a link with no class", !all.includes("data-dh-plain"), all);

  const LINK = "span:where([data-dh-href])";
  check("a rule for `a` is written for the span", css("a.btn, td a:link{color:red}").startsWith(`${LINK}.btn,td ${LINK}{`), css("a.btn, td a:link{color:red}"));
  check("a class or a tag that only starts with a is not a link", css(".a b,abbr{color:red}").startsWith(".a b,abbr{"), css(".a b,abbr{color:red}"));
  check("a rule for `span` leaves links alone", css("span{color:red}").startsWith("span:where(:not([data-dh-href])){"));
  check("a brace in a string does not end the rule", css('.q:before{content:"}"}.r{color:red}').includes(".r{color:red}"));

  // ---- What does not --------------------------------------------------------
  check("rules for the page itself go", css("body{margin:0}html,body,:root{height:100%}body.x{color:red}") === "");
  check("but a rule inside the page stays", css("body .x{color:red}").startsWith("body .x{"));
  check("a rule for everything stays inside the page", css("*{margin:0}").startsWith("body *{"));
  check("the sender's dark styles go", css("@media (prefers-color-scheme:dark){.x{color:#fff}}.y{color:red}").trim() === ".y{color:red}");
  check("imports and fonts go", css('@import url("https://t.example/a.css");@font-face{font-family:X;src:url(https://t.example/x)}.y{color:red}').trim() === ".y{color:red}");
  check("a block from Outlook or Word goes", css("p.MsoNormal{margin:0}.y{color:red}") === "");
  check("a rule with no end is left out", css(".x{color:red") === "");

  // ---- Ways out of a style block ----------------------------------------------
  const attacks = [
    '.x{content:"<img src=x onerror=alert(1)>"}',
    ".x{color:red}</sty/**/le><img src=x onerror=alert(1)>",
    ".x{color:red}<!--</sty--><!--le><img src=x onerror=alert(1)>{}",
    '.x[title="</style><script>alert(1)</script>"]{color:red}',
    ".x{color:red}\\3c/style><script>alert(1)</script>{}",
    "@media </style><script>alert(1)</script>{.x{color:red}}",
  ];
  for (const attack of attacks) {
    const out = read(mail(attack, "<p>Hi</p>"));
    const doc = new win.DOMParser().parseFromString(`<body>${out}</body>`, "text/html");
    check(
      `nothing gets out of the block: ${attack.slice(0, 44)}`,
      !doc.querySelector("img,script") && ![...doc.querySelectorAll("*")].some((el) => el.hasAttribute("onerror")),
      out
    );
    check("and the message still shows", doc.body.textContent.includes("Hi"), out);
  }

  // The block comes first, and a parser puts such a block in the head.
  const proxied = rewriteRemoteImagesThroughProxy(
    read(mail(".hero{background:url(https://cdn.example.com/a.png)}", '<div class="hero">Hi</div>')),
    "https://plan.example"
  );
  check("a picture in the styles goes through the app, and the styles stay", proxied.startsWith("<style>.hero{background:url(dhmail://localhost/"), proxied);
});
