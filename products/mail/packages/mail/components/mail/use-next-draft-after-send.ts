"use client";

/**
 * In the Drafts view, Send opens the next draft, as a discard does.
 *
 * A reader who sends many drafts had an empty pane after each one, and had to
 * click the next. The composer says that it sends (`onSending`) and then
 * closes (`onClose`), in one step. A close with no send before it is only a
 * close: the pane empties, as before.
 *
 * `openNext` is null outside the Drafts view.
 */

import * as React from "react";

export function useNextDraftAfterSend(
  openNext: (() => void) | null,
  closeCompose: () => void
): { onSending: () => void; onClose: () => void } {
  const sending = React.useRef(false);
  return {
    onSending: () => {
      sending.current = true;
    },
    onClose: () => {
      const sent = sending.current;
      sending.current = false;
      if (sent && openNext) openNext();
      else closeCompose();
    },
  };
}
