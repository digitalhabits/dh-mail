"use client";

import * as React from "react";

import { listHiddenMailboxes, MAILBOX_VISIBILITY_EVENT } from "@/lib/mail/mailbox-visibility";

/** Whether two lists hold the same strings in the same order. */
const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Every mailbox hidden from Mail. `shownKey` names the ones that show.
 *
 * Read when the shown ones change, and each time the store has saved one. A
 * schedule hides several at once: the page drops them all first, and the store
 * saves them one by one. Read once, too early, the list had only the first,
 * and a search missed the others.
 */
export function useHiddenMailboxes(shownKey: string): string[] {
  const [hidden, setHidden] = React.useState<string[]>([]);
  React.useEffect(() => {
    // The newest read is the one that counts: an older one can come in later.
    let newest = 0;
    const read = () => {
      const mine = ++newest;
      void listHiddenMailboxes()
        .then((list) => {
          // Keep the same array when the list did not change. A new array
          // makes a new `loadThreads`, and the effect that syncs on open then
          // runs again and cancels a Sync that the reader pressed.
          if (mine === newest) setHidden((prev) => (sameList(prev, list) ? prev : list));
        })
        .catch(() => undefined);
    };
    read();
    window.addEventListener(MAILBOX_VISIBILITY_EVENT, read);
    return () => {
      newest = -1;
      window.removeEventListener(MAILBOX_VISIBILITY_EVENT, read);
    };
  }, [shownKey]);
  return hidden;
}
