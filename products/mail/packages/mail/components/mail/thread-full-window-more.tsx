"use client";

/**
 * The "…" in the bar over the thread in the whole window (see
 * thread-full-window-bar). The bar is the pane's own toolbar, so this menu
 * holds what the pane's "…" holds: the buttons that did not fit on the
 * row. It also holds Pop out, which has no button on the row. The text
 * size is not in it: the Reader's "Aa" stands beside it.
 */

import { ThreadToolbarOverflow } from "@/components/mail/ThreadToolbarOverflow";
import type { ThreadToolbarSlot } from "@/components/mail/use-thread-toolbar-fold";
import type { ThreadPaneModel } from "@/components/mail/use-thread-pane";
import { mailHasTeamRecords } from "@/lib/mail/product-flavor";
import { formatShortcut } from "@/lib/mail/shortcuts";

export function ThreadFullWindowMore({ m }: { m: ThreadPaneModel }) {
  const { account, hidden, inTrash, shortcuts, t, threadId } = m;
  // Only the rows the row could not hold. Not the zoom: "Aa" is on the row.
  const inMenu = new Set<ThreadToolbarSlot>([...hidden].filter((slot) => slot !== "zoom" && slot !== "reader"));
  const ifFolded = <T,>(slot: ThreadToolbarSlot, action: T) =>
    inMenu.has(slot) ? action : undefined;
  return (
    <ThreadToolbarOverflow
      hidden={inMenu}
      zoom={m.zoom}
      onZoomAdjust={m.adjustZoomFromControls}
      onPrint={ifFolded("print", m.printThread)}
      onPopOut={m.popOutThread}
      pinned={m.pinned}
      onTogglePin={ifFolded("pin", m.onTogglePin)}
      unread={m.unread}
      onToggleUnread={ifFolded("read", m.onToggleUnread)}
      onSnooze={ifFolded("snooze", m.onSnooze)}
      onCancelSnooze={m.onCancelSnooze}
      snoozedUntil={m.snoozedUntil}
      folders={m.folders}
      account={account}
      threadId={threadId}
      onMoveToFolder={ifFolded("move", m.onMoveToFolder)}
      onMoveToJunk={m.onJunk}
      onMoveToInbox={m.onMoveToInbox}
      onArchive={m.onArchive}
      onTrash={inTrash ? undefined : () => m.onTrash({ account, threadId })}
      here={m.here}
      onUpdateRecords={
        mailHasTeamRecords() ? ifFolded("records", (hint?: string) => void m.updateRecordsFromThread(hint)) : undefined
      }
      recordsBusy={m.updatingRecords}
      printLabel={`${t("actionPrint")} (${formatShortcut(shortcuts.print)})`}
      popOutLabel={`${t("popOutChat")} (${formatShortcut(shortcuts.popOut)})`}
      pinShortcut={formatShortcut(shortcuts.togglePin)}
    />
  );
}
