"use client";

/**
 * The small marks before the date of a list row, in one place for the
 * three forms of a row: the mailbox is hidden, who in the team has it, the
 * team's comments on it, and the arrow of a thread that the reader forwarded.
 */

import { BellRing } from "lucide-react";
import { HiddenAccountMark } from "@/components/mail/hidden-account-mark";
import { TeamRowCommentMark, TeamRowMark } from "@/components/mail/team-layer";
import { ForwardedRowMark } from "@/components/mail/thread-forward-mark";
import { useMailT } from "@/lib/mail/i18n";
import { isThreadWatchedWhilePaused } from "@/lib/mail/pause-watch";
import { usePausedWatches } from "@/components/mail/use-paused-watches";

function WatchedRowMark({ account, threadId }: { account: string; threadId: string }) {
  const watches = usePausedWatches();
  const t = useMailT();
  if (!watches.length || !isThreadWatchedWhilePaused(account, threadId)) return null;
  const title = t("watchingWhilePaused");
  return (
    <span className="mr-1.5 inline-flex shrink-0 align-[-2px]" title={title}>
      <BellRing className="h-3.5 w-3.5 stroke-[1.75] text-[var(--mail-accent)]" aria-label={title} />
    </span>
  );
}

export function RowDateMarks({
  account,
  threadId,
  forwardedAt,
  repliedApartAt,
  tipId,
  tipRefs,
}: {
  account: string;
  threadId: string;
  forwardedAt?: string;
  repliedApartAt?: string;
  /** The row's newest Message-ID and the ones it names: what a build's marks know the conversation by. */
  tipId?: string;
  tipRefs?: string[];
}) {
  return (
    <>
      <WatchedRowMark account={account} threadId={threadId} />
      <HiddenAccountMark account={account} />
      <TeamRowMark account={account} threadId={threadId} />
      <TeamRowCommentMark thread={{ account, threadId, tipId, tipRefs }} />
      <ForwardedRowMark forwardedAt={forwardedAt} repliedApartAt={repliedApartAt} />
    </>
  );
}
