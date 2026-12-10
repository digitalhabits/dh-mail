/**
 * Command+R (Ctrl+R on Windows) with no thread open: Sync, as the button.
 *
 * With a thread open the key is Reply, as in Apple Mail (lib/mail/shortcuts),
 * and the thread answers it. With only the list in view the key did nothing
 * in the app, and in a browser it loaded the page again. A reader who knows
 * the key as "refresh" expects new mail from it.
 *
 * Not while typing, and not inside a menu or a dialog: those keys are theirs.
 *
 * No React here, so a suite can read it.
 */

export type SyncKeyEvent = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
};

export function isSyncKey(
  e: SyncKeyEvent,
  where: {
    /** A thread or a composer is on screen. */
    detailOpen: boolean;
    /** The focus is in a field. */
    typing: boolean;
    /** The key was pressed inside a menu, a list of choices or a dialog. */
    inMenu: boolean;
  }
): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.repeat) return false;
  if (e.key.toLowerCase() !== "r") return false;
  return !where.detailOpen && !where.typing && !where.inMenu;
}
