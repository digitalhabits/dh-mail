/**
 * A draft changed many times in a short time still opens in the composer.
 *
 * Each save gives the copy on an Exchange server a new id. The old id stayed
 * in the local copy of the mailbox, and in the Drafts list as it was read. So
 * the list showed the old version as a draft of its own, with the "Exchange"
 * badge, and it opened as an empty thread. And when the server did not delete
 * the old version, it was forgotten, and stayed on the server.
 *
 * The commands are faked at the shell. Every name and address is invented.
 */

import { openDraftRow } from "@/components/mail/draft-opening";
import { invalidateConnectedMailAccountsCache } from "@/lib/mail/connected-accounts-cache";
import { deleteExchangeDraftCopy, saveExchangeDraftCopy } from "@/lib/mail/exchange-drafts";
import { listProviderDrafts } from "@/lib/mail/inbox";
import { getDraft, setDraft } from "@/lib/mail/local-drafts";

import { check, suite } from "./harness.mjs";

const EX = "vera@mail.example.com";

/** The browser's draft store, in memory: enough of IndexedDB for local-drafts. */
const kept = new Map();
const request = (result) => {
  const req = { result, error: null, onsuccess: null, onerror: null };
  queueMicrotask(() => req.onsuccess?.({ target: req }));
  return req;
};
const objects = {
  get: (key) => request(structuredClone(kept.get(key))),
  getAll: () => request([...kept.values()].map((v) => structuredClone(v))),
  put: (value) => request(kept.set(value.key, structuredClone(value))),
  delete: (key) => request(kept.delete(key)),
};
globalThis.indexedDB = {
  open: () =>
    request({
      objectStoreNames: { contains: () => true },
      createObjectStore: () => objects,
      transaction: () => {
        const tx = { objectStore: () => objects, oncomplete: null, onerror: null };
        setTimeout(() => tx.oncomplete?.({ target: tx }), 0);
        return tx;
      },
      close: () => {},
    }),
};

const settings = {};
const server = new Map(); // id -> true, the Drafts folder on the server
const local = new Map(); // id -> row, the local copy of the mailbox
let saves = 0;
let busyDeletes = 0;
const heard = [];

function storeCall(op, args) {
  switch (op) {
    case "accounts.exists":
      return args.provider === "exchange" && args.email === EX;
    case "accounts.listForOwner":
    case "accounts.listAll":
      return args.provider === "exchange" ? [{ email: EX, ownerId: "local", historyId: null, lastSyncedAt: null, lastSyncError: null, inMailTab: true }] : [];
    case "settings.get":
      return settings[args.key] ?? null;
    case "settings.set":
      settings[args.key] = args.value;
      return null;
    case "messages.removeMessages":
      for (const id of args.messageIds) local.delete(id);
      return null;
    case "messages.thread":
      return { messages: [...local.values()].filter((m) => `c-${m.messageId}` === args.threadId) };
    case "messages.list":
      return {
        threads: [...local.values()].map((m) => ({ threadId: `c-${m.messageId}`, subject: m.subject, latest: { messageId: m.messageId, to: [], snippet: "", sentAt: 1, fromEmail: EX, fromName: "" } })),
        nextBefore: null,
      };
    case "sync.list":
      return [{ account: EX, folder: "", phase: "live" }];
    default:
      return null;
  }
}
/** A pass of the sync: the local copy becomes what the server has. */
const sync = () => {
  local.clear();
  for (const id of server.keys()) local.set(id, { messageId: id, isDraft: true, subject: "Invitation" });
};

const listeners = new Map();
globalThis.window = {
  __TAURI__: {
    core: {
      invoke: async (cmd, args) => {
        if (cmd === "mail_store_call") return storeCall(args.op, args.args);
        if (cmd === "mail_ews_save_draft") {
          const itemId = `draft-${++saves}`;
          server.set(itemId, true);
          let oldLeft = false;
          if (args.replaces) {
            if (busyDeletes > 0) {
              busyDeletes -= 1;
              oldLeft = true;
            } else server.delete(args.replaces);
          }
          return { itemId, oldLeft };
        }
        if (cmd === "mail_ews_delete_draft") {
          if (busyDeletes > 0) {
            busyDeletes -= 1;
            throw new Error("ews:busy: The server is busy.");
          }
          server.delete(args.itemId);
          return null;
        }
        if (cmd === "mail_scheduled_list") return [];
        throw new Error(`no such command in this test: ${cmd}`);
      },
    },
  },
  addEventListener: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  removeEventListener: () => {},
  setTimeout: (...a) => setTimeout(...a),
  dispatchEvent: (event) => {
    heard.push(event.type);
    for (const fn of listeners.get(event.type) ?? []) fn(event);
    return true;
  },
};
globalThis.CustomEvent ??= class extends Event {
  constructor(type, init) {
    super(type);
    this.detail = init?.detail;
  }
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const draft = (key, email, body) => ({
  kind: "compose", key, updatedAt: Date.now(), from: EX, subject: "Invitation", body,
  toList: [{ kind: "email", email }], ccList: [], bccList: [], showCc: false, showBcc: false, includeSignature: true, attachments: [],
});
const mime = (n) => `Subject: Invitation\r\n\r\nversion ${n}`;
async function open(row) {
  const calls = [];
  openDraftRow(row, {
    setSelected: (v) => calls.push(["select", v]),
    setSelectedPersonKey: () => {},
    startCompose: (v) => calls.push(["compose", v.draftKey]),
    closeCompose: () => calls.push(["close"]),
  });
  await wait(80);
  return calls.filter(([k, v]) => k === "compose" || (k === "select" && v)).map(([k, v]) => (k === "compose" ? v : `thread ${v.threadId}`)).join(",");
}

suite(async () => {
  invalidateConnectedMailAccountsCache();
  await setDraft(draft("compose:a", "otto@example.org", "<p>Newest words.</p>"));
  await saveExchangeDraftCopy("compose:a", EX, mime(1), []);
  sync();
  // The list as the reader has it on the screen, read before the next save.
  const shown = { id: "draft-1", origin: "exchange", account: EX, threadId: "c-draft-1", subject: "Invitation", snippet: "", to: ["otto@example.org"], updatedAt: null };

  heard.length = 0;
  await saveExchangeDraftCopy("compose:a", EX, mime(2), []);
  const rows = await listProviderDrafts(EX);
  check("an old version is not listed as a draft of its own", rows.length === 0, rows.map((r) => r.id).join(","));
  check("it leaves the local copy with the save", !local.has("draft-1"));
  check("the open list is told to read again", heard.includes("dh-mail-exchange-draft-copies"), heard.join(","));

  check("a row still on the screen opens the draft in the composer", (await open(shown)) === "compose:a", await open(shown));
  check("with its newest words", (await getDraft("compose:a"))?.body === "<p>Newest words.</p>");

  // A row whose link an earlier version of Mail did not keep.
  settings["dh-mail-exchange-draft-old-copies"] = "[]";
  check("also with no link kept, when the row is gone from the mailbox", (await open(shown)) === "compose:a", await open(shown));
  check("but not for another recipient", (await open({ ...shown, to: ["dana@example.net"] })) === "");

  // A draft that another program made on the server is not ours: its thread opens.
  local.set("theirs", { messageId: "theirs", isDraft: true, subject: "Invitation" });
  check("a draft made elsewhere opens as before", (await open({ ...shown, id: "theirs", threadId: "c-theirs" })) === "thread c-theirs");
  local.delete("theirs");

  // ---- No second copy left on the server --------------------------------------------
  busyDeletes = 1;
  await saveExchangeDraftCopy("compose:a", EX, mime(3), []);
  check("a busy server keeps the old version for now", server.has("draft-2") && server.has("draft-3"));
  sync();
  check("which the list does not show", (await listProviderDrafts(EX)).length === 0);
  await saveExchangeDraftCopy("compose:a", EX, mime(4), []);
  check("the next save deletes it", [...server.keys()].join(",") === "draft-4", [...server.keys()].join(","));

  await setDraft(draft("compose:b", "dana@example.net", "<p>B</p>"));
  await saveExchangeDraftCopy("compose:b", EX, mime(1), []);
  busyDeletes = 1;
  await deleteExchangeDraftCopy("compose:a").catch(() => {});
  await saveExchangeDraftCopy("compose:b", EX, mime(2), []);
  check("a sent draft's copy goes later too, when it could not go at once", [...server.keys()].join(",") === "draft-6", [...server.keys()].join(","));

  // ---- Many drafts, many changes ----------------------------------------------------
  const keys = Array.from({ length: 60 }, (_, i) => `compose:many-${i}`);
  for (let round = 0; round < 3; round += 1) {
    await Promise.all(keys.map((k) => saveExchangeDraftCopy(k, EX, mime(round), [])));
    if (round === 1) sync();
  }
  check("sixty drafts changed three times have one copy each", server.size === 61, server.size);
  check("and no row of their own in the list", (await listProviderDrafts(EX)).length === 0);
});
