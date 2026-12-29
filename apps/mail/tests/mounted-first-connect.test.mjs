/**
 * The first sign-in, called off. A reader who closed the browser tab had
 * every Connect button locked for five minutes, with no way out but to start
 * the app again (2026-12-29).
 */

import { installDom } from "./mounted-dom.mjs";

installDom();

void import("./mounted-first-connect.impl.mjs").catch((err) => {
  console.error("the mounted suite could not start:", err);
  process.exit(1);
});
