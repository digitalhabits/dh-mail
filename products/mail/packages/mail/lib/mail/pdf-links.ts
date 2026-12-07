/**
 * Hyperlinks inside a previewed PDF open outside Mail, never inside the app window.
 *
 * pdf.js draws link annotations as plain `<a href>` elements inside the main
 * document. Without an explicit handler, clicking one navigates the Mail
 * webview to that web page (or bypasses Mail's own composer for `mailto:`).
 * Internal PDF destinations (`#...`) stay inside pdf.js so table-of-contents
 * links continue to jump between pages.
 */

import { isOpenableMailUrl } from "@/lib/mail/frame-messages";

/** Return the external URL to open for a clicked PDF link, or null to leave it to pdf.js. */
export function pdfExternalLinkTarget(
  anchor: { getAttribute(name: string): string | null; href?: string } | null
): string | null {
  if (!anchor) return null;
  const raw = anchor.getAttribute("href")?.trim();
  if (!raw || raw.startsWith("#")) return null;
  if (isOpenableMailUrl(raw)) return raw;
  const resolved = anchor.href?.trim();
  if (resolved && isOpenableMailUrl(resolved)) return resolved;
  return null;
}

/**
 * Intercept clicks on external links inside a mounted pdf.js container.
 *
 * Runs in the capture phase so pdf.js and outer modal handlers cannot swallow
 * or double-open the link. Returns a cleanup function for `destroy()`.
 */
export function bindPdfExternalLinks(
  container: HTMLElement,
  follow: (url: string) => unknown
): () => void {
  const handle = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    if (event.type === "click" && event.button !== 0) return;
    const anchor =
      event.target instanceof Element ? event.target.closest("a[href]") : null;
    const target = pdfExternalLinkTarget(anchor as HTMLAnchorElement | null);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    void follow(target);
  };
  container.addEventListener("click", handle, true);
  container.addEventListener("auxclick", handle, true);
  return () => {
    container.removeEventListener("click", handle, true);
    container.removeEventListener("auxclick", handle, true);
  };
}
