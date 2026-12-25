import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * The chips of a recipient field, and the scroll they get when there are many.
 *
 * A long list unfolds while somebody writes in the field. At its full height
 * it pushed the message, the files and Send out of the card, and the card
 * does not scroll (2026-12-22). Here the list stops at about four and a half
 * rows and scrolls: the half row shows that there is more. The box to type
 * in stays outside, so it is always in view, and so do the suggestions,
 * which a scrolling box would cut off.
 *
 * The element is always there, as `contents` when it does not scroll. If it
 * came and went, the chips would mount again in the middle of a press on
 * one, and the click or the drag would be lost.
 */
export function RecipientChipBox({
  scrolls,
  count,
  selected,
  focusIndexRef,
  onEmptyPress,
  children,
}: {
  scrolls: boolean;
  count: number;
  selected: Set<number>;
  focusIndexRef: React.RefObject<{ focusIndex: number | null }>;
  onEmptyPress: () => void;
  children: React.ReactNode;
}) {
  const boxRef = React.useRef<HTMLDivElement | null>(null);
  const lastCount = React.useRef(count);

  // Somebody added goes at the end, so the end is what to show.
  React.useLayoutEffect(() => {
    const grew = count > lastCount.current;
    lastCount.current = count;
    const box = boxRef.current;
    if (grew && scrolls && box) box.scrollTop = box.scrollHeight;
  }, [count, scrolls]);

  // The arrow keys can go to a chip that is scrolled away.
  React.useLayoutEffect(() => {
    const at = focusIndexRef.current?.focusIndex;
    if (!scrolls || at == null) return;
    boxRef.current?.children[at]?.scrollIntoView({ block: "nearest" });
  }, [scrolls, selected, focusIndexRef]);

  return (
    <div
      ref={boxRef}
      data-recipient-chips={scrolls ? "scroll" : ""}
      className={cn(
        scrolls
          ? // The padding is room for the ring round a selected chip.
            "-m-[3px] flex max-h-[126px] w-[calc(100%+6px)] flex-wrap items-center gap-1.5 overflow-y-auto overflow-x-hidden overscroll-contain p-[3px]"
          : "contents"
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onEmptyPress();
      }}
    >
      {children}
    </div>
  );
}
