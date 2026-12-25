/**
 * Archive, delete, junk and move of an Outlook conversation: which of its
 * messages go.
 *
 * Graph finds a conversation in every folder, Sent Items too. All of them
 * were moved, so Delete put the reader's own sent replies in Deleted Items,
 * and Archive took them out of Sent. In Outlook itself, and in the Exchange
 * path here (`itemsFor` in exchange-actions.ts), a sent reply stays in Sent.
 *
 * The copy follows the same rule: `folder_rows` in actions.rs. A change in
 * one is a change in both, because no later pass would correct the copy.
 */

import "server-only";

import { getOutlookMailFolder, moveOutlookConversation, type GraphMessage } from "@/lib/outlook/api";

export type OutlookMoveKind =
  | "archive"
  | "unarchive"
  | "trash"
  | "untrash"
  | "junk"
  | "notjunk"
  | "move"
  | "unmove";

const ALIASES = ["inbox", "sentitems", "deleteditems", "junkemail", "archive"] as const;
type Place = (typeof ALIASES)[number] | "other";
type FolderIds = Map<string, Place>;

/** A folder's id does not change, so it is asked for once a run. */
const folderIds = new Map<string, FolderIds>();

/** For a test that needs a new mailbox. */
export function forgetOutlookFolderIds(): void {
  folderIds.clear();
}

async function folderIdsOf(account: string, token: string): Promise<FolderIds> {
  const key = account.trim().toLowerCase();
  const known = folderIds.get(key);
  if (known) return known;
  const ids: FolderIds = new Map();
  // One after the other: Graph throttles a burst (see outlook-folders.ts).
  for (const alias of ALIASES) {
    try {
      const folder = await getOutlookMailFolder(token, alias);
      if (folder?.id) ids.set(folder.id, alias);
    } catch (err) {
      // 404: a mailbox without that folder. Any other error stops the move.
      // It is tried again, and never made without the knowledge of Sent.
      if ((err as { status?: number } | null)?.status !== 404) throw err;
    }
  }
  folderIds.set(key, ids);
  return ids;
}

/** The messages of a conversation that an action moves. */
export function messagesToMove<T extends Pick<GraphMessage, "parentFolderId">>(
  kind: OutlookMoveKind,
  messages: readonly T[],
  placeOf: (message: T) => Place,
  /** The folder of a move, by id: where it goes, or where an undo takes it from. */
  folderId?: string
): T[] {
  const inAny = (...places: Place[]) => messages.filter((m) => places.includes(placeOf(m)));
  const notIn = (...places: Place[]) => messages.filter((m) => !places.includes(placeOf(m)));
  // A conversation of sent mail only: the reader acts on the sent mail.
  const onlySent = messages.every((m) => placeOf(m) === "sentitems");
  if (onlySent && kind !== "archive") return [...messages];
  switch (kind) {
    case "archive": {
      const inbox = inAny("inbox");
      // Archived from a folder of the reader's own. Not when something is in
      // Archive: a second try of a half-done archive ends there.
      return inbox.length || inAny("archive").length ? inbox : inAny("other");
    }
    case "unarchive":
      return notIn("inbox", "sentitems", "deleteditems", "junkemail");
    case "trash":
      return notIn("sentitems", "deleteditems");
    case "untrash":
      return inAny("deleteditems");
    case "junk":
      return notIn("sentitems", "deleteditems", "junkemail");
    case "notjunk":
      return inAny("junkemail");
    case "move":
      return notIn("sentitems", "deleteditems").filter((m) => m.parentFolderId !== folderId || !folderId);
    case "unmove":
      return folderId
        ? messages.filter((m) => m.parentFolderId === folderId)
        : notIn("inbox", "sentitems", "deleteditems", "junkemail");
  }
}

const DESTINATIONS: Record<Exclude<OutlookMoveKind, "move">, string> = {
  archive: "archive",
  trash: "deleteditems",
  junk: "junkemail",
  unarchive: "inbox",
  untrash: "inbox",
  notjunk: "inbox",
  unmove: "inbox",
};

/**
 * Do the action on Graph. Answers how many messages the conversation has:
 * none means that it is gone from the mailbox.
 */
export async function moveOutlookThread(
  account: string,
  token: string,
  threadId: string,
  kind: OutlookMoveKind,
  folderId?: string,
  /** Messages that stay where they are: a pause hides them (held-back.ts). */
  except: readonly string[] = []
): Promise<number> {
  const destination = kind === "move" ? folderId : DESTINATIONS[kind];
  if (!destination) throw Object.assign(new Error("No folder to move to."), { status: 400 });
  const ids = await folderIdsOf(account, token);
  return moveOutlookConversation(token, threadId, destination, (messages) =>
    messagesToMove(kind, messages, (m) => ids.get(m.parentFolderId ?? "") ?? "other", folderId).filter(
      (m) => !except.includes(m.id)
    )
  );
}
