/**
 * A read that finds the same newest message still brings the started reply.
 *
 * A conversation with only a draft has no messages. Two reads of it always
 * agree on the newest message (none), and the second one was thrown away:
 * a scheduled message that was made a draft again opened as an empty page.
 */

import { keepThreadWithDraftOf } from "@/components/mail/thread-messages";
import { isMailThreadCacheFresh } from "@/lib/mail/thread-cache";
import { check, suite } from "./harness.mjs";

suite(async () => {
  const thread = (providerDraft) => ({
    account: "nora@work.example",
    threadId: "t1",
    subject: "Plan",
    messages: [],
    ...(providerDraft ? { providerDraft } : null),
  });
  const draft = (ref, updatedAt) => ({ ref, updatedAt, bodyText: "Hello", to: [], cc: [], bcc: [] });

  const empty = thread();
  check("a draft that was not there before is shown", keepThreadWithDraftOf(empty, thread(draft("d1", "2026-12-25T10:00:00Z"))).providerDraft?.ref === "d1");
  check("nothing new keeps the same object", keepThreadWithDraftOf(empty, thread()) === empty);

  const withDraft = thread(draft("d1", "2026-12-25T10:00:00Z"));
  check("the same draft keeps the same object", keepThreadWithDraftOf(withDraft, thread(draft("d1", "2026-12-25T10:00:00Z"))) === withDraft);
  check(
    "a draft changed in another program is taken",
    keepThreadWithDraftOf(withDraft, thread(draft("d1", "2026-12-25T11:00:00Z"))).providerDraft?.updatedAt === "2026-12-25T11:00:00Z"
  );
  check("a draft that is gone is dropped", keepThreadWithDraftOf(withDraft, thread()).providerDraft === undefined);

  const kept = (t) => ({ thread: t, tipAt: "2026-12-25T10:00:00Z", bytes: 1 });
  check("a kept copy with nothing in it is read again", isMailThreadCacheFresh(kept(empty), "2026-12-25T10:00:00Z") === false);
  check("a kept copy with its draft is used", isMailThreadCacheFresh(kept(withDraft), "2026-12-25T10:00:00Z") === true);
});
