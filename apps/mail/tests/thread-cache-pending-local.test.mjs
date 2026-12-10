/**
 * Optimistic `local-*` send bubbles are session-only placeholders. Persisting
 * them to the thread cache (RAM or IndexedDB) made an unsent message show up
 * after a restart as a solid "sent" bubble above the real dashed outbox bubble
 * until the fresh thread read replaced the cache (reported 2026-12-10).
 *
 * All data is invented.
 */

import {
  getCachedMailThread,
  invalidateCachedMailThread,
  loadCachedMailThread,
  setCachedMailThread,
  tipAtFromThread,
} from "@/lib/mail/thread-cache";
import { check, suite } from "./harness.mjs";

const ACCOUNT = "vera@mail.test";
const THREAD_ID = "notes-42";

/** Minimal in-memory IndexedDB stub supporting the thread-body cache stores. */
function installThreadBodyIdb() {
  const stores = new Map([
    ["bodies", new Map()],
    ["meta", new Map()],
  ]);
  const makeReq = (result) => {
    const req = { result, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const makeStore = (name) => {
    const map = stores.get(name);
    return {
      get: (key) => makeReq(map.get(key)),
      put: (value) => {
        map.set(value.key, structuredClone(value));
        return makeReq(value.key);
      },
      delete: (key) => {
        map.delete(key);
        return makeReq(undefined);
      },
      index: () => ({ getAll: () => makeReq([...map.values()]) }),
      createIndex: () => {},
    };
  };
  const db = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore: (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return makeStore(name);
    },
    deleteObjectStore: (name) => {
      stores.set(name, new Map());
    },
    transaction: (names) => {
      const list = Array.isArray(names) ? names : [names];
      const tx = {
        objectStore: (name) => {
          if (!list.includes(name)) throw new Error(`store ${name} not in tx`);
          return makeStore(name);
        },
        oncomplete: null,
        onabort: null,
        onerror: null,
        error: null,
      };
      queueMicrotask(() => tx.oncomplete?.({ target: tx }));
      return tx;
    },
    close: () => {},
    onclose: null,
    onversionchange: null,
  };
  globalThis.indexedDB = {
    open: () => {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    },
  };
  return { bodies: stores.get("bodies"), meta: stores.get("meta") };
}

const realMessage = {
  id: "msg-1",
  fromName: "Sam Writer",
  fromEmail: "sam@example.org",
  toEmails: [ACCOUNT],
  ccEmails: [],
  sentAt: "2026-12-10T12:00:00.000Z",
  bodyText: "Here is the draft chapter.",
  own: false,
};

const pendingLocalMessage = {
  id: "local-1796905320000",
  fromName: "You",
  fromEmail: ACCOUNT,
  toEmails: ["sam@example.org"],
  ccEmails: [],
  sentAt: "2026-12-10T12:22:00.000Z",
  bodyText: "Thanks, my notes are attached.",
  own: true,
};

const threadWithPending = {
  account: ACCOUNT,
  threadId: THREAD_ID,
  subject: "Draft chapter",
  participants: ["Sam Writer", "You"],
  messages: [realMessage, pendingLocalMessage],
  hasOlder: false,
  hasNewer: false,
  reply: {
    inReplyTo: "",
    references: "",
    to: ["sam@example.org"],
    cc: [],
    allTo: ["sam@example.org"],
    allCc: [],
  },
};

suite(async () => {
  const { bodies } = installThreadBodyIdb();

  // 1. tipAtFromThread ignores optimistic local-* bubbles.
  check(
    "tipAtFromThread ignores pending local-* messages",
    tipAtFromThread(threadWithPending) === realMessage.sentAt
  );

  // 2. setCachedMailThread strips local-* from both RAM and IndexedDB.
  setCachedMailThread(ACCOUNT, THREAD_ID, threadWithPending, pendingLocalMessage.sentAt);
  await new Promise((r) => setTimeout(r, 20));
  const ram = getCachedMailThread(ACCOUNT, THREAD_ID);
  check(
    "RAM cache strips pending local-* bubble",
    ram != null &&
      ram.thread.messages.length === 1 &&
      ram.thread.messages[0].id === realMessage.id
  );
  check(
    "RAM cache tipAt clamps to newest real message when local-* is stripped",
    ram?.tipAt === realMessage.sentAt
  );
  const diskRow = bodies.get(`${ACCOUNT}|${THREAD_ID}`);
  check(
    "IndexedDB cache never stores pending local-* bubble",
    diskRow != null &&
      diskRow.thread.messages.length === 1 &&
      diskRow.thread.messages[0].id === realMessage.id
  );

  // 3. Simulate a legacy IndexedDB row written by an older build that still holds a local-* bubble.
  invalidateCachedMailThread(ACCOUNT, THREAD_ID);
  await new Promise((r) => setTimeout(r, 20));
  bodies.set(`${ACCOUNT}|${THREAD_ID}`, {
    key: `${ACCOUNT}|${THREAD_ID}`,
    account: ACCOUNT,
    threadId: THREAD_ID,
    tipAt: pendingLocalMessage.sentAt,
    thread: structuredClone(threadWithPending),
    bytes: 512,
    updatedAt: Date.now(),
    own: "|",
    heldBack: "",
  });

  const hydrated = await loadCachedMailThread(ACCOUNT, THREAD_ID);
  await new Promise((r) => setTimeout(r, 20));
  check(
    "loadCachedMailThread strips stale local-* bubble from legacy IndexedDB row",
    hydrated != null &&
      hydrated.thread.messages.length === 1 &&
      hydrated.thread.messages[0].id === realMessage.id &&
      hydrated.tipAt === realMessage.sentAt
  );
  const healedDisk = bodies.get(`${ACCOUNT}|${THREAD_ID}`);
  check(
    "loadCachedMailThread heals the legacy IndexedDB row on disk",
    healedDisk != null && healedDisk.thread.messages.length === 1
  );

  // 4. A legacy IndexedDB row with ONLY a local-* bubble is dropped completely.
  const onlyLocalId = "notes-only-local";
  bodies.set(`${ACCOUNT}|${onlyLocalId}`, {
    key: `${ACCOUNT}|${onlyLocalId}`,
    account: ACCOUNT,
    threadId: onlyLocalId,
    tipAt: pendingLocalMessage.sentAt,
    thread: { ...threadWithPending, threadId: onlyLocalId, messages: [pendingLocalMessage] },
    bytes: 256,
    updatedAt: Date.now(),
    own: "|",
    heldBack: "",
  });
  const dropped = await loadCachedMailThread(ACCOUNT, onlyLocalId);
  await new Promise((r) => setTimeout(r, 20));
  check("legacy IndexedDB row containing only local-* bubbles is discarded", dropped === null);
  check("discarded local-only row is removed from IndexedDB", !bodies.has(`${ACCOUNT}|${onlyLocalId}`));
});
