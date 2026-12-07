/**
 * Forward-deleting at the end of a line keeps the current line's block format.
 *
 * Pure unit checks for `blockFormatDiff` and `deleteLineEndOps`. The mounted
 * Quill walk lives in `mounted-editor-list-delete.test.mjs`.
 */

import { blockFormatDiff, deleteLineEndOps } from "@/lib/delete-line-end";

import { check, suite } from "./harness.mjs";

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

suite(async () => {
  check(
    "diff from plain paragraph to bullet sets list: bullet",
    eq(blockFormatDiff({}, { list: "bullet" }), { list: "bullet" })
  );
  check(
    "diff from bullet to plain paragraph clears list",
    eq(blockFormatDiff({ list: "bullet" }, {}), { list: null })
  );
  check(
    "diff between identical formats is null",
    blockFormatDiff({ list: "bullet" }, { list: "bullet" }) === null
  );
  check(
    "diff preserves indent alongside list",
    eq(blockFormatDiff({}, { list: "bullet", indent: 1 }), {
      list: "bullet",
      indent: 1,
    })
  );
  check(
    "diff clears indent when pulling an indented item into an unindented one",
    eq(blockFormatDiff({ list: "bullet", indent: 1 }, { list: "bullet" }), {
      indent: null,
    })
  );

  check(
    "bullet item above an empty paragraph removes the blank line and keeps the bullet",
    eq(
      deleteLineEndOps({
        index: 7,
        currentFormats: { list: "bullet" },
        currentIsEmptyPlainBlock: false,
        nextFormats: {},
        nextLength: 1,
      }),
      [{ retain: 7 }, { delete: 1 }, { retain: 1, attributes: { list: "bullet" } }]
    )
  );

  check(
    "bullet item above a plain paragraph pulls the paragraph into the bullet",
    eq(
      deleteLineEndOps({
        index: 7,
        currentFormats: { list: "bullet" },
        currentIsEmptyPlainBlock: false,
        nextFormats: {},
        nextLength: 6,
      }),
      [
        { retain: 7 },
        { delete: 1 },
        { retain: 5 },
        { retain: 1, attributes: { list: "bullet" } },
      ]
    )
  );

  check(
    "non-empty plain paragraph above a bullet pulls the item out of the list",
    eq(
      deleteLineEndOps({
        index: 5,
        currentFormats: {},
        currentIsEmptyPlainBlock: false,
        nextFormats: { list: "bullet" },
        nextLength: 5,
      }),
      [
        { retain: 5 },
        { delete: 1 },
        { retain: 4 },
        { retain: 1, attributes: { list: null } },
      ]
    )
  );

  check(
    "empty plain paragraph above a bullet deletes only the blank line and keeps the bullet",
    eq(
      deleteLineEndOps({
        index: 0,
        currentFormats: {},
        currentIsEmptyPlainBlock: true,
        nextFormats: { list: "bullet" },
        nextLength: 5,
      }),
      [{ delete: 1 }]
    )
  );

  check(
    "empty bullet item at index 0 above a plain paragraph keeps the bullet",
    eq(
      deleteLineEndOps({
        index: 0,
        currentFormats: { list: "bullet" },
        currentIsEmptyPlainBlock: false,
        nextFormats: {},
        nextLength: 6,
      }),
      [{ delete: 1 }, { retain: 5 }, { retain: 1, attributes: { list: "bullet" } }]
    )
  );

  check(
    "two bullet items merge with no redundant format op",
    eq(
      deleteLineEndOps({
        index: 4,
        currentFormats: { list: "bullet" },
        currentIsEmptyPlainBlock: false,
        nextFormats: { list: "bullet" },
        nextLength: 5,
      }),
      [{ retain: 4 }, { delete: 1 }]
    )
  );
});
