/**
 * Build the Quill delta ops for forward-deleting at the end of a line.
 *
 * Quill 2 stores block formats (such as `{ list: "bullet" }`) on each line's
 * trailing newline. When the user presses Delete at the end of a line, Quill
 * removes that newline and leaves the next line's newline in place. Quill's
 * built-in `handleDelete` has two bugs when copying the current line's block
 * formats onto the surviving newline: it reads `getFormat(range.index, 1)`
 * (the current line's newline) instead of `next.formats()`, and it passes
 * `(curFormats, nextFormats)` to `AttributeMap.diff` in the reverse order.
 * Because of those bugs, pressing Delete at the end of a bullet item above a
 * blank line or plain paragraph removes the bullet from the current item.
 *
 * This helper computes the diff from `nextFormats` to `currentFormats` and
 * applies it to the surviving newline. When the current line is an empty plain
 * paragraph (`<p><br></p>`), the next line keeps its own block formats, which
 * matches Quill's `handleBackspace` rule for an empty preceding paragraph.
 *
 * No React and no DOM here, so unit tests can import this directly.
 */

export type DeleteLineEndOp =
  | { retain: number; attributes?: Record<string, unknown> }
  | { delete: number };

/** Return the attribute map that turns `from` into `to`, or null if equal. */
export function blockFormatDiff(
  from: Record<string, unknown>,
  to: Record<string, unknown>
): Record<string, unknown> | null {
  const diff: Record<string, unknown> = {};
  let changed = false;
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  for (const key of keys) {
    if (!Object.is(from[key], to[key])) {
      diff[key] = to[key] === undefined ? null : to[key];
      changed = true;
    }
  }
  return changed ? diff : null;
}

/** Build the Quill delta ops to merge `next` into `current` on forward-delete. */
export function deleteLineEndOps({
  index,
  currentFormats,
  currentIsEmptyPlainBlock,
  nextFormats,
  nextLength,
}: {
  index: number;
  currentFormats: Record<string, unknown>;
  currentIsEmptyPlainBlock: boolean;
  nextFormats: Record<string, unknown>;
  nextLength: number;
}): DeleteLineEndOp[] {
  const ops: DeleteLineEndOp[] = [];
  if (index > 0) ops.push({ retain: index });
  ops.push({ delete: 1 });
  if (!currentIsEmptyPlainBlock && nextLength >= 1) {
    const diff = blockFormatDiff(nextFormats, currentFormats);
    if (diff) {
      if (nextLength > 1) ops.push({ retain: nextLength - 1 });
      ops.push({ retain: 1, attributes: diff });
    }
  }
  return ops;
}
