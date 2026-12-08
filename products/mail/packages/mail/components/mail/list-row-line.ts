/**
 * The line under a row of the mail list, and where the list leaves it out.
 * Plain class names, with no component, so a test can read them.
 */

import { cn } from "@/lib/utils";

/**
 * The line under a row. It starts where the words do, not at the list's
 * edge, so the faces stand in one clear column (2026-10-27). Drawn as a
 * hairline of its own, not a border, so the row keeps its height and the
 * list's measured rows do not move by a pixel each. The open row's card
 * is drawn over it.
 *
 * In the narrow list of faces there are no words, and it runs the width.
 */
export const ROW_LINE = "shadow-[inset_0_-1px_0_var(--mail-row-line)]";

const LINE_FROM = "after:pointer-events-none after:absolute after:bottom-0 after:right-0 after:h-px after:bg-[var(--mail-row-line)]";

/** Marks a row that draws the line, so the list's end can find its last one. */
const LINED_ROW = "mail-row-lined";

/**
 * For the last group of rows in the list: its last row has no line. A line
 * divides two rows, and nothing stands under that one. Put it on the
 * element that holds the rows. If an open stack ends the group, the person
 * row above it keeps its line, and the stack's own last row has none.
 */
// Written out in full: the style build reads these names from the source text.
export const LIST_END_NO_LINE = "[&>.mail-row-lined:last-child]:shadow-none [&>.mail-row-lined:last-child]:after:hidden";

export function rowLine({ narrow, smallFace, oneLineFace }: { narrow?: boolean; smallFace?: boolean; oneLineFace?: boolean }): string {
  if (narrow) return cn(LINED_ROW, ROW_LINE);
  // The edge (30px), the face (36px, 32px or 28px) and the gap after it (12px or 10px).
  return cn(
    LINED_ROW,
    LINE_FROM,
    smallFace ? "after:left-[68px]" : oneLineFace ? "after:left-[74px]" : "after:left-[78px]"
  );
}
