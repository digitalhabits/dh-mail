/**
 * Command+R with no thread open is Sync (lib/mail/sync-key).
 *
 * With a thread open the key is Reply, and it must stay Reply: a sync there
 * would take the key from the action a reader presses most. While typing,
 * and inside a menu or a dialog, the key is not the list's.
 */

import { isSyncKey } from "@/lib/mail/sync-key";
import { DEFAULT_MAIL_SHORTCUTS } from "@/lib/mail/shortcuts";

import { check, suite } from "./harness.mjs";

const key = (over = {}) => ({ key: "r", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, ...over });
const list = { detailOpen: false, typing: false, inMenu: false };

suite(async () => {
  check("Command+R with only the list in view is Sync", isSyncKey(key(), list));
  check("Ctrl+R is too, for Windows", isSyncKey(key({ metaKey: false, ctrlKey: true }), list));
  check("a capital R from Caps Lock is the same key", isSyncKey(key({ key: "R" }), list));

  check("with a thread or a composer open it is not Sync: the key is Reply there",
    !isSyncKey(key(), { ...list, detailOpen: true }) && DEFAULT_MAIL_SHORTCUTS.reply.key === "r" && DEFAULT_MAIL_SHORTCUTS.reply.meta === true);
  check("not while typing, as in the search field", !isSyncKey(key(), { ...list, typing: true }));
  check("not inside a menu or a dialog", !isSyncKey(key(), { ...list, inMenu: true }));

  check("Shift+Command+R is Reply all, not Sync", !isSyncKey(key({ shiftKey: true }), list));
  check("Option+Command+R is not Sync", !isSyncKey(key({ altKey: true }), list));
  check("a plain R is a letter", !isSyncKey(key({ metaKey: false }), list));
  check("a key held down syncs once", !isSyncKey(key({ repeat: true }), list));
  check("another letter is not Sync", !isSyncKey(key({ key: "t" }), list));
});
