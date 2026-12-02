"use client";

import * as React from "react";

import { MIN_BUBBLE_WIDTH, saveBubbleWidth, showBubbleWidth } from "@/lib/mail/bubble-width";
import { useMailT } from "@/lib/mail/i18n";
import { cn } from "@/lib/utils";

/** How long the message that was dragged is held in place after the drop. */
const HOLD_MS = 1500;

type Hold = {
  /** Put the message back where it stood. After each change of width. */
  fix: () => void;
  /** The drag is over: hold a little longer, for the frames' new heights. */
  letGo: () => void;
};

/**
 * Keep `box` where it stands on the screen while the thread around it
 * changes height: every message rewraps as the width changes, and each mail
 * frame reports its new height a moment later. Each change is taken back by
 * scrolling, in the same frame (a ResizeObserver), because the Mac app's
 * engine has no scroll anchoring of its own (see webkit-has-no-bottom-
 * anchored-scroll). After the drop it holds for HOLD_MS, or until the
 * reader scrolls, clicks or types.
 */
function holdInPlace(box: HTMLElement): Hold {
  const scroller = box.closest<HTMLElement>("[data-thread-scroller]");
  const top = box.getBoundingClientRect().top;
  const fix = () => {
    if (!scroller) return;
    const moved = box.getBoundingClientRect().top - top;
    if (Math.abs(moved) > 0.5) scroller.scrollTop += moved;
  };
  if (!scroller) return { fix, letGo: () => {} };
  const content = scroller.querySelector(".mail-thread-column") ?? scroller.firstElementChild;
  const observer = new ResizeObserver(fix);
  if (content) observer.observe(content);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    scroller.removeEventListener("wheel", stop);
    scroller.removeEventListener("pointerdown", stop);
    window.removeEventListener("keydown", stop, true);
  };
  const letGo = () => {
    fix();
    timer = setTimeout(stop, HOLD_MS);
    scroller.addEventListener("wheel", stop, { passive: true });
    scroller.addEventListener("pointerdown", stop);
    window.addEventListener("keydown", stop, true);
  };
  return { fix, letGo };
}

/**
 * True while the message fills the width every message may take: its edge
 * is that limit. A message narrower than the limit is as wide as its words,
 * and its edge is only where they end.
 */
function useFillsLimit(
  boxRef: React.RefObject<HTMLElement | null>,
  columnRef: React.RefObject<HTMLElement | null>
): boolean {
  const [fills, setFills] = React.useState(false);
  React.useEffect(() => {
    const box = boxRef.current;
    const column = columnRef.current;
    if (!box || !column) return;
    const read = () => setFills(box.getBoundingClientRect().width >= column.getBoundingClientRect().width - 2);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    observer.observe(column);
    return () => observer.disconnect();
  }, [boxRef, columnRef]);
  return fills;
}

/**
 * The outer edge of a message, to drag it wider or narrower.
 *
 * On the side away from the speaker's corner: the right edge of a message
 * from somebody else, the left edge of one's own, which grows to the left.
 * The width is for every message (see lib/mail/bubble-width). A
 * double-click puts the default back.
 *
 * Only on a message that fills the width limit (useFillsLimit). The limit
 * is one for every message, so the edge of a narrower message was not the
 * thing it moved: dragged out, that message stayed as it was while others
 * grew, and over the whole window the column slid sideways; dragged in, the
 * wider messages above it snapped to its edge (Ulrik, 2026-12-01).
 *
 * The width follows the pointer, and the message being dragged stays where
 * it stands on the screen while the thread rewraps around it. Before, the
 * thread moved under the pointer and took the message with it, so the
 * edge being held ran off (Ulrik, 2026-12-01).
 */
export function BubbleWidthHandle({
  own,
  zoom = 1,
  boxRef,
  columnRef,
}: {
  own: boolean;
  zoom?: number;
  /** The message's box: the edge the reader sees and drags. */
  boxRef: React.RefObject<HTMLElement | null>;
  /** The message's column: the widest it may be now. */
  columnRef: React.RefObject<HTMLElement | null>;
}) {
  const t = useMailT();
  const fills = useFillsLimit(boxRef, columnRef);
  const [dragging, setDragging] = React.useState(false);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = boxRef.current;
    const column = columnRef.current;
    if (!box || !column || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const scale = zoom || 1;
    /*
      Two starting points, so the drag answers at once either way. Inward,
      from the edge the reader holds: the message narrows as the pointer
      moves. Outward, from the widest a message may be now: every message
      with room grows. Measured from the limit alone, a message narrower
      than its limit did nothing until the pointer crossed the gap between
      its edge and the limit. In the box's own pixels: the stream is zoomed,
      the pointer is not.
    */
    const rect = box.getBoundingClientRect();
    const fromEdge = rect.width / scale;
    const fromLimit = column.getBoundingClientRect().width / scale;
    let last = fromLimit;
    let moved = false;
    const hold = holdInPlace(box);
    setDragging(true);
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      const outward = own ? -dx : dx;
      last = Math.max(MIN_BUBBLE_WIDTH, outward >= 0 ? fromLimit + outward : fromEdge + outward);
      moved = true;
      showBubbleWidth(last, own ? "left" : "right");
      hold.fix();
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      // A press without a move is not a new width (the first of a double-click).
      if (moved) saveBubbleWidth(last, own ? "left" : "right");
      hold.letGo();
      setDragging(false);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };
  // Kept while it is being dragged: a message dragged past its words stops
  // filling the limit, and the edge must not leave the pointer mid-drag.
  if (!fills && !dragging) return null;
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("messageWidthHandle")}
      title={t("messageWidthHandle")}
      onPointerDown={onPointerDown}
      onDoubleClick={(e) => {
        e.stopPropagation();
        const box = boxRef.current;
        const hold = box ? holdInPlace(box) : null;
        saveBubbleWidth(null);
        hold?.letGo();
      }}
      className={cn(
        // The area to grab is a little wider than the line it shows.
        "group/edge absolute bottom-2 top-2 z-10 flex w-2.5 touch-none justify-center",
        "cursor-col-resize",
        // Across the edge, so the line sits on it, not beside it.
        own ? "-left-1.5" : "-right-1.5"
      )}
    >
      {/* Shown only with the pointer on the edge itself. A band on the
          whole message is in the way of reading it. */}
      <span
        aria-hidden
        className="h-full w-[3px] rounded-full bg-stone-400/80 opacity-0 transition-opacity group-hover/edge:opacity-100"
      />
    </div>
  );
}
