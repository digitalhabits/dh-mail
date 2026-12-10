/**
 * Dark-theme tinted banner surfaces (scheduled message hints and failed or
 * waiting outbox bubbles) must all have `.mail-shell[data-theme="dark"]`
 * overrides in `mail.css`, so light dark-mode text is never drawn on a pale
 * light-mode tint.
 */

import fs from "node:fs";
import path from "node:path";
import { check, suite } from "./harness.mjs";

const MAIL_PKG = path.resolve(process.cwd(), "../../products/mail/packages/mail");
const mailCss = fs.readFileSync(path.join(MAIL_PKG, "mail.css"), "utf8");
const scheduledSrc = fs.readFileSync(
  path.join(MAIL_PKG, "components/mail/ScheduledMessageView.tsx"),
  "utf8"
);

suite(async () => {
  check("ScheduledMessageView uses bg-teal-50/70 tint", scheduledSrc.includes("bg-teal-50/70"));
  for (const selector of [
    '.mail-shell[data-theme="dark"] .bg-teal-50\\/70',
    '.mail-shell[data-theme="dark"] .bg-teal-50\\/60',
    '.mail-shell[data-theme="dark"] .bg-teal-900\\/5',
    '.mail-shell[data-theme="dark"] .bg-amber-50\\/70',
    '.mail-shell[data-theme="dark"] .bg-red-50\\/60',
    '.mail-shell[data-theme="dark"] .hover\\:text-teal-950:hover',
  ]) {
    check(`mail.css maps ${selector} in dark theme`, mailCss.includes(selector));
  }
});
