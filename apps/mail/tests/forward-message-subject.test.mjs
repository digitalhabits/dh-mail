/**
 * Forwarding an earlier message in a thread keeps that message's own subject,
 * even when a later bounce or renamed reply changed the thread's subject.
 */

import { forwardSubjectOf, sourceSubjectOf } from "@/lib/mail/forwarded-message";

import { check, suite } from "./harness.mjs";

suite(async () => {
  check(
    "sourceSubjectOf prefers the forwarded message's own subject over thread.subject",
    sourceSubjectOf(
      { subject: "Autumn seminar" },
      "Undeliverable: Autumn seminar"
    ) === "Autumn seminar"
  );
  check(
    "sourceSubjectOf trims whitespace around the message's subject",
    sourceSubjectOf(
      { subject: "  Autumn seminar  " },
      "Undeliverable: Autumn seminar"
    ) === "Autumn seminar"
  );
  check(
    "sourceSubjectOf falls back to thread.subject when the message carries none",
    sourceSubjectOf({ subject: "" }, "Autumn seminar") === "Autumn seminar" &&
      sourceSubjectOf({}, "Autumn seminar") === "Autumn seminar" &&
      sourceSubjectOf(undefined, "Autumn seminar") === "Autumn seminar"
  );
  check(
    "forwardSubjectOf adds Fwd: to a plain subject",
    forwardSubjectOf("Autumn seminar") === "Fwd: Autumn seminar"
  );
  check(
    "forwardSubjectOf does not double-prefix an existing Fwd:",
    forwardSubjectOf("Fwd: Autumn seminar") === "Fwd: Autumn seminar" &&
      forwardSubjectOf("fw: Autumn seminar") === "fw: Autumn seminar"
  );
});
