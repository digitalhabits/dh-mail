"use client";

/*
 * A group of the thread's action strip (ThreadActionStrip in
 * thread-pane-parts): the pane's text size with the button that fills the
 * window with the thread. It is not in the strip over the whole window,
 * which has the Reader's text size.
 */

import { Maximize2 } from "lucide-react";

import { ThreadAction } from "@/components/mail/ThreadAction";
import { openThreadFullWindow } from "@/components/mail/thread-full-window";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { AA_BUTTON_CLASS, ZoomTextSize } from "@/components/mail/ZoomControls";

/** The pane's text size, and the button that fills the window with the thread. */
export function ThreadZoomAndReader({ m }: { m: ThreadPaneModel }) {
  return (
    <>
      {m.hidden.has("zoom") ? null : (
        <ZoomTextSize zoom={m.zoom} onAdjust={m.adjustZoomFromControls} className={AA_BUTTON_CLASS} />
      )}
      <ThreadReaderAction m={m} />
    </>
  );
}

/**
 * Show the whole thread over the whole window (thread-full-window). On
 * every thread. Behind the ellipsis when the row is too narrow.
 */
function ThreadReaderAction({ m }: { m: ThreadPaneModel }) {
  if (m.hidden.has("reader") || m.floating) return null;
  return <ThreadAction label={m.t("readerOpenThread")} icon={Maximize2} onClick={openThreadFullWindow} />;
}
