/**
 * Back online, every mailbox's worker looks at once, and so sends what the
 * reader did offline. A worker that failed while the network was gone was
 * otherwise left to wait out its back-off, up to five minutes.
 */

import { wakeRunningGmailSyncs } from "@/lib/mail/local-store";
import { startLocalStoreSync, stopLocalStoreSync, wakeEverySyncWhenOnline } from "../src/local-store";

import { check, suite } from "./harness.mjs";

const commands = [];
let runningGmail = [];
globalThis.window = {
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  __TAURI__: {
    core: {
      invoke: async (cmd, args) => {
        commands.push({ cmd, ...args });
        if (cmd === "mail_sync_start") {
          runningGmail = [...new Set([...runningGmail, ...args.accounts.map((a) => a.toLowerCase())])];
          return args.accounts;
        }
        if (cmd === "mail_sync_stop") {
          runningGmail = runningGmail.filter((a) => a !== args.account.toLowerCase());
          return null;
        }
        if (cmd === "mail_sync_running") return [...runningGmail];
        return null;
      },
    },
  },
};

/** A window of its own, to fire "online" on. */
function target() {
  const listeners = new Map();
  return {
    addEventListener: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    removeEventListener: (name, fn) => listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn)),
    fire: (name) => (listeners.get(name) ?? []).forEach((fn) => fn()),
    count: (name) => (listeners.get(name) ?? []).length,
  };
}

const wakes = () => commands.filter((c) => c.cmd === "mail_sync_wake").map((c) => c.account).sort().join(",");

suite(async () => {
  await startLocalStoreSync([
    { email: "Vera@gmail.example", provider: "gmail", inMailTab: true },
    { email: "ann@gmail.example", provider: "gmail", inMailTab: true },
  ]);
  const win = target();
  const stop = wakeEverySyncWhenOnline(win);
  check("nothing is woken before the network comes back", wakes() === "");
  win.fire("online");
  await new Promise((r) => setTimeout(r, 0));
  check("back online, every Gmail worker is woken", wakes() === "ann@gmail.example,vera@gmail.example", wakes());

  commands.length = 0;
  await stopLocalStoreSync("ann@gmail.example");
  win.fire("online");
  await new Promise((r) => setTimeout(r, 0));
  check("a removed mailbox is not", wakes() === "vera@gmail.example", wakes());

  stop();
  check("and the listener can be taken off", win.count("online") === 0);

  // Manual Sync wakes every running native Gmail worker through mail_sync_running + mail_sync_wake.
  commands.length = 0;
  runningGmail = ["vera@gmail.example", "bo@gmail.example"];
  const woken = await wakeRunningGmailSyncs();
  check(
    "manual Sync wakes every running Gmail worker",
    woken.sort().join(",") === "bo@gmail.example,vera@gmail.example" &&
      wakes() === "bo@gmail.example,vera@gmail.example",
    `${woken.join(",")} / ${wakes()}`
  );

  // Outside Tauri, wakeRunningGmailSyncs safely returns an empty list.
  const prevTauri = globalThis.window.__TAURI__;
  globalThis.window.__TAURI__ = undefined;
  const none = await wakeRunningGmailSyncs();
  globalThis.window.__TAURI__ = prevTauri;
  check("without Tauri, wakeRunningGmailSyncs is a safe no-op", Array.isArray(none) && none.length === 0);
});
