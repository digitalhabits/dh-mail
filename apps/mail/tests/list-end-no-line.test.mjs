/**
 * The last row in the mail list has no line under it
 * (components/mail/list-row-line.ts).
 *
 * No walk can read a drawn line: happy-dom lays nothing out. So this checks
 * the two halves that must agree: each row that draws a line carries the
 * mark, and the list's end looks for that mark on its last row.
 */

import { LIST_END_NO_LINE, rowLine } from "@/components/mail/list-row-line";

import { check, suite } from "./harness.mjs";

const MARK = "mail-row-lined";
const has = (classes, name) => classes.split(/\s+/).includes(name);

suite(async () => {
  for (const [name, shape] of [
    ["a wide row", {}],
    ["a compact row", { smallFace: true }],
    ["a one-line row", { oneLineFace: true }],
    ["a narrow row", { narrow: true }],
  ]) {
    check(`${name} carries the mark`, has(rowLine(shape), MARK), rowLine(shape));
  }
  // The narrow row draws its line as a shadow, the others as a hairline after the row.
  check("the list's end removes the hairline of its last row", has(LIST_END_NO_LINE, `[&>.${MARK}:last-child]:after:hidden`), LIST_END_NO_LINE);
  check("and the shadow line of a narrow one", has(LIST_END_NO_LINE, `[&>.${MARK}:last-child]:shadow-none`), LIST_END_NO_LINE);
});
