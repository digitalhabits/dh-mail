"use client";

/*
 * Two groups of the thread's action strip (ThreadActionStrip in
 * thread-pane-parts): Reply, Reply all and Forward at its start, and the
 * pane's text size with the button that fills the window with the thread.
 * Neither is in the strip over the whole window, which has the Reader's
 * text size and leaves replying to each message and the reply tray.
 */

import { Forward, Maximize2, Reply, ReplyAll } from "lucide-react";

import { ThreadAction } from "@/components/mail/ThreadAction";
import { THREAD_ACTION_ACTIVE_CLASS } from "@/components/mail/thread-actions";
import { openThreadFullWindow } from "@/components/mail/thread-full-window";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { AA_BUTTON_CLASS, ZoomTextSize } from "@/components/mail/ZoomControls";
import { formatShortcut } from "@/lib/mail/shortcuts";
import { cn } from "@/lib/utils";

/**
 * Reply, Reply all and Forward, a step up from the toolbar's other icons.
 * Their arrows are thin and fill less of the box than the envelope or the
 * bin beside them, so at the same size they looked a size smaller.
 */
const ARROW_ICON_CLASS =
  "[&_svg]:size-[21px] group-data-[tight]/toolbar:[&_svg]:size-[19px]";

/** Reply, Reply all and Forward, first in the pane's strip. */
export function ThreadReplyActions({ m, showReplyAll }: { m: ThreadPaneModel; showReplyAll: boolean }) {
  const { mode, shortcuts, startForward, startReply, t } = m;
  return (
    <>
      <ThreadAction
        label={`${t("actionReply")} (${formatShortcut(
          shortcuts.reply
        )})`}
        icon={Reply}
        className={cn(ARROW_ICON_CLASS, mode === "reply" && THREAD_ACTION_ACTIVE_CLASS)}
        onClick={() => startReply(false)}
      />
      {/* Only where it reaches somebody Reply does not — the same rule
          the buttons at the foot of the thread follow, and the same
          one Gmail follows. A mail from one person to you alone has
          nobody for it to add, so the strip was offering a second way
          to do exactly what Reply does. It stays while a reply-all is
          being written, so the button that opened the composer does
          not vanish out from under it. */}
      {showReplyAll || mode === "replyAll" ? (
        <ThreadAction
          label={`${t("actionReplyAll")} (${formatShortcut(
            shortcuts.replyAll
          )})`}
          icon={ReplyAll}
          className={cn(ARROW_ICON_CLASS, mode === "replyAll" && THREAD_ACTION_ACTIVE_CLASS)}
          onClick={() => startReply(true)}
        />
      ) : null}
      <ThreadAction
        label={`${t("actionForward")} (${formatShortcut(
          shortcuts.forward
        )})`}
        icon={Forward}
        className={cn(ARROW_ICON_CLASS, mode === "forward" && THREAD_ACTION_ACTIVE_CLASS)}
        onClick={startForward}
      />
    </>
  );
}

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
