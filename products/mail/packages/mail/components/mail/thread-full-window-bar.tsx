"use client";

/**
 * The parts of the bar over the thread in the whole window (see
 * thread-full-window) that the pane's toolbar does not have.
 *
 * The bar is the pane's own toolbar (ThreadActionStrip), so it has the same
 * buttons as the thread in its pane, as Gmail does. Reply and Forward are
 * not in it: they are on each message and in the reply tray at the foot.
 * This file adds the way back on the left, and on the right where the
 * thread is in the list, with the arrows to the rows above and below it.
 *
 * The bar stands where the window's title bar is, so its empty parts drag
 * the window, and it keeps clear of the Mac's traffic lights and of the
 * window buttons on Windows (`.mail-reader-topbar` in mail.css).
 */

import * as React from "react";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";

import { ReaderTextSize } from "@/components/mail/MessageReader";
import { ThreadAction } from "@/components/mail/ThreadAction";
import { ThreadFullWindowMore } from "@/components/mail/thread-full-window-more";
import { closeThreadFullWindow } from "@/components/mail/thread-full-window";
import type { ReaderPlace, ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { useMailT } from "@/lib/mail/i18n";

/** The strip's box in the whole window, in place of the pane's. */
const WINDOW_STRIP_CLASS =
  "mail-thread-toolbar mail-reader-topbar relative z-[1] shrink-0 border-b border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread)]";
/** In a window of its own with the system's title bar over it (Windows, a
    browser): no room to keep. */
const OWN_WINDOW_STRIP_CLASS =
  "mail-thread-toolbar relative z-[1] shrink-0 border-b border-[var(--mail-thread-chrome-line)] bg-[var(--mail-thread)] px-4";

/** Where the reader view is drawn: over the main window, or as a window of its own. */
export type ReaderLook = "whole" | "own";

/** What the strip shows only in the reader view. */
export type WindowStripParts = {
  /** The strip's own box: where it stands decides its room and its drag. */
  frame: {
    className: string;
    dragRegion?: string;
    style?: React.CSSProperties;
    /** The height of the row of buttons, when not 48px. */
    rowClassName?: string;
  };
  back: React.ReactNode;
  /** The text size and the "…", side by side. */
  sizeAndMore: React.ReactNode;
  place: React.ReactNode;
};

/** Back to the list. Esc does the same. */
function ReaderBackButton() {
  const t = useMailT();
  return (
    <span data-thread-full-window-exit className="contents">
      <ThreadAction label={`${t("readerBackToList")} (Esc)`} icon={ArrowLeft} onClick={closeThreadFullWindow} />
    </span>
  );
}

/** "4 of 9", and the rows above and below. Nothing when there is no list. */
function ReaderPlaceNav({ place }: { place?: ReaderPlace }) {
  const t = useMailT();
  if (!place || place.count < 1 || place.index < 0) return null;
  return (
    <div className="flex shrink-0 items-center gap-1">
      <span className="px-1 text-[13px] tabular-nums text-[var(--mail-thread-meta)]">
        {t("readerPlace", { n: place.index + 1, count: place.count })}
      </span>
      <ThreadAction
        label={t("readerPrevious")}
        icon={ChevronLeft}
        disabled={place.index === 0}
        onClick={() => place.onStep(-1)}
      />
      <ThreadAction
        label={t("readerNext")}
        icon={ChevronRight}
        disabled={place.index >= place.count - 1}
        onClick={() => place.onStep(1)}
      />
    </div>
  );
}

/**
 * The strip's parts in the reader view, or null in the pane.
 *
 * In a window of its own (a double-click on a row) there is no list behind
 * it: no Back and no place in a list. The window's close button is the way
 * out. In the Mac app the strip is the window's top row: the traffic lights
 * stand at its left and its empty parts drag the window, as Outlook's
 * message window does. It stood in a second row under an empty one
 * (Ulrik, 2026-12-04). Elsewhere the system's title bar is over it.
 */
export function windowStripParts(
  m: ThreadPaneModel,
  look: ReaderLook | null,
  place?: ReaderPlace,
  ownWindowTop = false
): WindowStripParts | null {
  if (!look) return null;
  if (look === "own") {
    return {
      frame: ownWindowTop
        ? {
            className: `${WINDOW_STRIP_CLASS} pr-4`,
            dragRegion: "deep",
            // 44px, as the main window's title strip: the traffic lights
            // stand in its middle (popout.rs). At 48px the buttons stood
            // lower than the lights.
            rowClassName: "h-11",
          }
        : { className: OWN_WINDOW_STRIP_CLASS },
      back: null,
      sizeAndMore: (
        <>
          <ReaderTextSize />
          <ThreadFullWindowMore m={m} />
        </>
      ),
      place: null,
    };
  }
  return {
    frame: {
      className: WINDOW_STRIP_CLASS,
      dragRegion: "deep",
      style: { paddingRight: "var(--mail-titlebar-right, 1.25rem)" },
    },
    back: <ReaderBackButton />,
    sizeAndMore: (
      <>
        <ReaderTextSize />
        <ThreadFullWindowMore m={m} />
      </>
    ),
    place: <ReaderPlaceNav place={place} />,
  };
}
