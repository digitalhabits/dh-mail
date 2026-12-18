"use client";

/*
 * Parts of the thread's action strip (ThreadActionStrip in
 * thread-pane-parts): the pane's text size, and the button that fills the
 * window with the thread. Neither is in the strip over the whole window,
 * which has the Reader's text size. The full-window button is the last
 * button of the strip, in its corner, as a window's own controls are
 * (Ulrik, 2026-12-15).
 */

import { Maximize2 } from "lucide-react";

import { ThreadAction } from "@/components/mail/ThreadAction";
import { openThreadFullWindow } from "@/components/mail/thread-full-window";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { AA_BUTTON_CLASS, ZoomTextSize } from "@/components/mail/ZoomControls";

/** The pane's text size. */
export function ThreadZoom({ m }: { m: ThreadPaneModel }) {
  if (m.hidden.has("zoom")) return null;
  return <ZoomTextSize zoom={m.zoom} onAdjust={m.adjustZoomFromControls} className={AA_BUTTON_CLASS} />;
}

/**
 * Show the whole thread over the whole window (thread-full-window). On
 * every thread. Behind the ellipsis when the row is too narrow.
 */
export function ThreadReaderAction({ m }: { m: ThreadPaneModel }) {
  if (m.hidden.has("reader") || m.floating) return null;
  return <ThreadAction label={m.t("readerOpenThread")} icon={Maximize2} onClick={openThreadFullWindow} />;
}
