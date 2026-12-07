/**
 * Hyperlinks inside a previewed PDF open outside Mail, never inside the app window.
 */

import { Window } from "happy-dom";

import { bindPdfExternalLinks, pdfExternalLinkTarget } from "@/lib/mail/pdf-links";

import { check, suite } from "./harness.mjs";

const win = new Window();
for (const key of ["window", "document", "Element", "MouseEvent"]) {
  globalThis[key] = key === "window" ? win : win[key];
}

suite(async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  container.innerHTML =
    '<a id="web" href="https://events.example.org/register"><span>Register</span></a>' +
    '<a id="mail" href="mailto:host@example.org">Email host</a>' +
    '<a id="toc" href="#page=2">Page 2</a>' +
    '<a id="js" href="javascript:alert(1)">Bad</a>';

  check(
    "web links resolve to their URL",
    pdfExternalLinkTarget(container.querySelector("#web")) ===
      "https://events.example.org/register"
  );
  check(
    "mailto links resolve to their mailto URL",
    pdfExternalLinkTarget(container.querySelector("#mail")) ===
      "mailto:host@example.org"
  );
  check(
    "internal PDF page anchors stay inside pdf.js",
    pdfExternalLinkTarget(container.querySelector("#toc")) === null
  );
  check(
    "javascript: URLs are ignored",
    pdfExternalLinkTarget(container.querySelector("#js")) === null
  );

  const opened = [];
  const unbind = bindPdfExternalLinks(container, (url) => opened.push(url));

  // Click on a child element inside a web link (as pdf.js annotations can nest).
  const webSpan = container.querySelector("#web span");
  const webEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  let bubbledToBody = false;
  const onBody = () => {
    bubbledToBody = true;
  };
  document.body.addEventListener("click", onBody);
  webSpan.dispatchEvent(webEvent);
  check("web link click is prevented", webEvent.defaultPrevented);
  check("web link click stops before outer handlers", !bubbledToBody);
  check(
    "web link click calls follow with the URL",
    opened.length === 1 && opened[0] === "https://events.example.org/register",
    JSON.stringify(opened)
  );

  // mailto: click is also intercepted and handed to followMailLink.
  const mailEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  container.querySelector("#mail").dispatchEvent(mailEvent);
  check("mailto click is prevented", mailEvent.defaultPrevented);
  check(
    "mailto click calls follow with the mailto URL",
    opened.length === 2 && opened[1] === "mailto:host@example.org",
    JSON.stringify(opened)
  );

  // Internal anchor (#page=2) is NOT prevented so pdf.js scrolls to the destination.
  const tocEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  container.querySelector("#toc").dispatchEvent(tocEvent);
  check("internal anchor click is not prevented", !tocEvent.defaultPrevented);
  check("internal anchor does not call follow", opened.length === 2);

  // Middle-click (auxclick button 1) also opens outside Mail.
  const midEvent = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
  container.querySelector("#web").dispatchEvent(midEvent);
  check("middle-click is prevented and opens outside", midEvent.defaultPrevented && opened.length === 3);

  // Cleanup removes listeners.
  unbind();
  const afterEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  container.querySelector("#web").dispatchEvent(afterEvent);
  check("cleanup detaches the listener", !afterEvent.defaultPrevented && opened.length === 3);

  document.body.removeEventListener("click", onBody);
});
