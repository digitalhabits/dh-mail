/**
 * The hiding of mailboxes, kept in the mail store as well as in this
 * window's own storage, so every copy of the app on this computer has the
 * same schedules and knows why a mailbox is hidden.
 *
 * Whether a mailbox is shown in Mail is in the store, and so is the same for
 * every copy. The rest — the schedule, a hide with an end, and that the
 * schedule (not the reader) hid it — was in the window's own storage, which
 * is one per copy: the app and a development build of it keep two. One copy
 * hid a mailbox on its schedule; the other found it hidden with no word of
 * why, took it for a hide by hand, and held it hidden past the end of the
 * schedule, saying "By you" (Ulrik, 2026-12-03).
 *
 * The window's storage stays, as the copy read at once when the page starts;
 * the store is the one that counts.
 */

import { mailStore } from "@/lib/mail/store";

/** The key in the store's settings. */
export const SHARED_HIDE_KEY = "mailbox-hide";

/**
 * What to do with the two copies of the state, as text.
 *
 * - `take`: the store has one and this window's differs: use the store's.
 * - `seed`: the store has none yet (the first start of a version that keeps
 *   it there): this window's goes into the store.
 * - `same`: nothing to do.
 */
export function sharedHideStep(shared: string | null, local: string | null): "take" | "seed" | "same" {
  if (shared == null) return local == null ? "same" : "seed";
  return shared === local ? "same" : "take";
}

export async function loadSharedHide(): Promise<string | null> {
  try {
    return await mailStore().settings.get(SHARED_HIDE_KEY);
  } catch {
    return null;
  }
}

// Saves begun by this window, and whether a write to the store is in flight.
let saves = 0;
let unsettled = 0;
let pendingJson: string | null = null;

function flushSave(): void {
  const json = pendingJson;
  if (json == null) {
    unsettled = 0;
    return;
  }
  pendingJson = null;
  const done = () => {
    if (pendingJson != null) flushSave();
    else unsettled = 0;
  };
  try {
    void mailStore()
      .settings.set(SHARED_HIDE_KEY, json)
      .catch(() => undefined)
      .finally(done);
  } catch {
    /* no store here (a test page): this window's storage holds it */
    done();
  }
}

export function saveSharedHide(json: string): void {
  saves += 1;
  pendingJson = json;
  if (unsettled > 0) return;
  unsettled = 1;
  flushSave();
}

/**
 * Read the store's state, and say what to do with it (`sharedHideStep`).
 * `local` is read after the store answers: it is this window's state then.
 *
 * `busy`: this window saved while the read was on its way, or a save of
 * its own is not answered yet. Then the store's answer can be older than
 * this window's state, and it is not taken; the next look decides.
 *
 * `error`: the store failed to answer. The caller skips seeding, so a read
 * failure never overwrites the store with stale local state.
 */
export async function readSharedHide(
  local: () => string | null
): Promise<{ step: "take" | "seed" | "same" | "busy" | "error"; shared: string | null }> {
  const before = saves;
  let shared: string | null;
  try {
    shared = await mailStore().settings.get(SHARED_HIDE_KEY);
  } catch {
    return { step: "error", shared: null };
  }
  if (unsettled > 0 || saves !== before) return { step: "busy", shared };
  return { step: sharedHideStep(shared, local()), shared };
}
