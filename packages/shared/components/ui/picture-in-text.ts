/**
 * A picture in the message, treated as part of the text.
 *
 * A click on a picture drew a frame around it and left the caret beside it.
 * The frame said "selected" and the editor had nothing selected, so cut and
 * copy took nothing, and a paste went in next to the old picture. Now the
 * selection covers the picture, and the editor's own cut, copy, paste and
 * delete do the rest.
 *
 * A drag moves it. Quill cancels every drag that starts in its text, so a
 * picture that was dragged never left its place.
 */

type Op = { insert?: unknown; retain?: number; delete?: number; attributes?: Record<string, unknown> };

/** The parts of a Quill editor that this file uses. */
export type PictureEditor = {
  root: HTMLElement;
  getIndex: (blot: never) => number;
  getContents: (index: number, length: number) => { ops: Op[] };
  getSelection: () => { index: number; length: number } | null;
  setSelection: (index: number, length: number, source?: "user" | "api" | "silent") => void;
  getLeaf: (index: number) => [{ domNode?: Node } | null, number];
  updateContents: (delta: never, source?: "user" | "api" | "silent") => unknown;
};

/** Where the picture is in the text, or null when it is not in it any more. */
export function pictureIndex(editor: PictureEditor, img: HTMLImageElement): number | null {
  const find = (editor.constructor as { find?: (node: Node) => unknown }).find;
  if (!find || !editor.root.contains(img)) return null;
  const blot = find.call(editor.constructor, img);
  if (!blot) return null;
  try {
    const index = editor.getIndex(blot as never);
    return index >= 0 ? index : null;
  } catch {
    return null;
  }
}

/** Put the editor's selection on the picture. */
export function selectPicture(editor: PictureEditor, img: HTMLImageElement): void {
  const index = pictureIndex(editor, img);
  if (index !== null) editor.setSelection(index, 1, "user");
}

/** True while the selection is this picture and nothing else. */
export function pictureIsSelected(editor: PictureEditor, img: HTMLImageElement): boolean {
  const range = editor.getSelection();
  return Boolean(range && range.length === 1 && range.index === pictureIndex(editor, img));
}

/**
 * The edit that moves what is at `from` to `to`, one place long. Both count
 * in the text as it is now. One edit, so one undo takes it back. Null when
 * the picture would stay where it is.
 */
export function moveOps(from: number, to: number, picture: Op): Op[] | null {
  if (to === from || to === from + 1) return null;
  const ops: Op[] =
    to < from
      ? [{ retain: to }, picture, { retain: from - to }, { delete: 1 }]
      : [{ retain: from }, { delete: 1 }, { retain: to - from - 1 }, picture];
  return ops.filter((op) => op.retain !== 0);
}

/**
 * Let a picture be dragged to another place in the same message.
 *
 * `caretToPoint` puts the caret under the pointer, and says whether there is
 * text there. The listeners for the drag are on the window, and first in
 * line: a dragged picture also looks like a file, and the composer would
 * attach it. They are there only while a picture is moving.
 */
export function bindPictureDrag(
  wrapper: HTMLElement,
  getEditor: () => PictureEditor | null | undefined,
  caretToPoint: (clientX: number, clientY: number) => boolean,
  onSelect: (img: HTMLImageElement | null) => void
): () => void {
  let stop: (() => void) | null = null;

  const onDragStart = (event: DragEvent) => {
    const under =
      event.target instanceof HTMLImageElement
        ? event.target
        : wrapper.ownerDocument.elementFromPoint(event.clientX, event.clientY);
    const editor = getEditor();
    if (!editor || !(under instanceof HTMLImageElement) || !editor.root.contains(under)) return;
    const img = under;
    // Quill cancels every drag that starts in its text. This one it must not see.
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    // The frame goes, and the caret comes back: it shows where the picture
    // will land.
    onSelect(null);

    const inText = (e: DragEvent) => e.target instanceof Node && editor.root.contains(e.target);
    const onDragOver = (e: DragEvent) => {
      e.stopPropagation();
      if (!inText(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      caretToPoint(e.clientX, e.clientY);
    };
    const onEnterOrLeave = (e: DragEvent) => e.stopPropagation();
    const onDrop = (e: DragEvent) => {
      e.stopPropagation();
      e.preventDefault();
      const from = pictureIndex(editor, img);
      if (from === null || !inText(e) || !caretToPoint(e.clientX, e.clientY)) return;
      const to = editor.getSelection()?.index;
      const picture = editor.getContents(from, 1).ops[0];
      if (to === undefined || !picture) return;
      const ops = moveOps(from, to, picture);
      if (ops) editor.updateContents({ ops } as never, "user");
      const at = !ops ? from : to > from ? to - 1 : to;
      editor.setSelection(at, 1, "user");
      const node = editor.getLeaf(at + 1)[0]?.domNode;
      if (node instanceof HTMLImageElement) onSelect(node);
    };
    const end = () => {
      window.removeEventListener("dragenter", onEnterOrLeave, true);
      window.removeEventListener("dragleave", onEnterOrLeave, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("drop", onDrop, true);
      window.removeEventListener("dragend", end, true);
      stop = null;
    };
    stop?.();
    stop = end;
    window.addEventListener("dragenter", onEnterOrLeave, true);
    window.addEventListener("dragleave", onEnterOrLeave, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("drop", onDrop, true);
    window.addEventListener("dragend", end, true);
  };

  wrapper.addEventListener("dragstart", onDragStart, true);
  return () => {
    wrapper.removeEventListener("dragstart", onDragStart, true);
    stop?.();
  };
}
