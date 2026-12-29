/**
 * The writes the mailbox has not confirmed yet.
 *
 * A delete or an archive is optimistic on screen and a request underneath,
 * and the request runs in this webview — a window closed right behind the
 * click killed it, the mailbox was never told, and the mail was back on the
 * next open. Every mutating call is counted here, and the count is mirrored
 * to the shell, which holds a closing window (and a quitting app) until it
 * reaches zero. See `pending.rs` and the guards in the app's `lib.rs`.
 *
 * A message that still counts down to its send is counted too
 * (`holdMailWrite`, from undo-send.tsx). Nothing had been asked of anybody
 * yet, so the app closed at once, and the message and its draft were gone.
 */

import { tauriInvoke } from "@/lib/mail/store/tauri";

let pending = 0;

function report(): void {
  const invoke = tauriInvoke();
  if (!invoke) return;
  void Promise.resolve(invoke("set_pending_mail_writes", { count: pending })).catch(() => {});
}

/** Count something the mailbox must still hear of. Call the answer when it is done. */
export function holdMailWrite(): () => void {
  pending += 1;
  report();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    pending -= 1;
    report();
  };
}

/** Count this write until it settles, either way. Returns the same promise. */
export function trackMailWrite<T>(work: Promise<T>): Promise<T> {
  const done = holdMailWrite();
  work.then(done, done);
  return work;
}
