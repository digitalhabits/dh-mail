"use client";

import * as React from "react";

import { requestUnpauseChallenge } from "@/components/mail/UnpauseChallenge";
import { readMailPauseState, useMailPauseState } from "@/components/mail/use-mail-pause";
import { mailSay } from "@/lib/mail/i18n";
import { sayDone } from "@/lib/mail/undo-slot";
import {
  accountHasPauseControl,
  isPersonWatchedWhilePaused,
  isThreadWatchedWhilePaused,
  listPausedPersonWatches,
  listPausedWatches,
  subscribePausedPersonWatches,
  subscribePausedWatches,
  unwatchPersonWhilePaused,
  unwatchThreadWhilePaused,
  watchPersonWhilePaused,
  watchThreadWhilePaused,
  type PausedPersonTarget,
  type PausedPersonWatch,
  type PausedThreadWatch,
} from "@/lib/mail/pause-watch";
import { mailPauseVerdictForAccount, watchWordsForPrompt } from "@/lib/mail/quiet-hours";

const EMPTY_WATCHES: PausedThreadWatch[] = [];
const EMPTY_PERSON_WATCHES: PausedPersonWatch[] = [];
const getSnapshot = () => listPausedWatches();
const getServerSnapshot = () => EMPTY_WATCHES;
const getPeopleSnapshot = () => listPausedPersonWatches();
const getPeopleServerSnapshot = () => EMPTY_PERSON_WATCHES;

/** React hook returning the current list of active watched threads. */
export function usePausedWatches(): PausedThreadWatch[] {
  return React.useSyncExternalStore(
    subscribePausedWatches,
    getSnapshot,
    getServerSnapshot
  );
}

/** React hook returning the current list of active watched people and groups. */
export function usePausedPersonWatches(): PausedPersonWatch[] {
  return React.useSyncExternalStore(
    subscribePausedPersonWatches,
    getPeopleSnapshot,
    getPeopleServerSnapshot
  );
}

/**
 * Ask for the configured single-thread friction words before turning on
 * "Let replies through while paused" for an actively paused mailbox.
 * Planning ahead (when not paused) or when friction is 0 returns true at once.
 */
export function requestWatchWhilePaused(account: string): Promise<boolean> {
  const state = readMailPauseState();
  const now = new Date();
  const words = watchWordsForPrompt(state, account, now);
  if (words <= 0) return Promise.resolve(true);
  const paused = mailPauseVerdictForAccount(state, account, now).paused;
  const menuItem = mailSay(paused ? "hoursStatusGetEarlyTakes" : "hoursMenuToGetEarly");
  return requestUnpauseChallenge(words, {
    title: mailSay("watchChallengeTitle"),
    lead: mailSay("watchChallengeLead"),
    confirm: mailSay("watchChallengeConfirm"),
    hint: mailSay("watchChallengeHint", { item: menuItem }),
  });
}

/**
 * Toggle "Let replies come through while paused" for one conversation.
 * Turning off is always immediate; turning on while paused runs the friction gate first.
 */
export async function toggleThreadWatchWithChallenge(
  account: string,
  threadId: string
): Promise<boolean> {
  if (isThreadWatchedWhilePaused(account, threadId)) {
    unwatchThreadWhilePaused(account, threadId);
    sayDone(mailSay("watchWhilePausedDisabled"));
    return false;
  }
  const ok = await requestWatchWhilePaused(account);
  if (!ok) return false;
  watchThreadWhilePaused({ account, threadId });
  sayDone(mailSay("watchWhilePausedEnabled"));
  return true;
}

/**
 * Ask for the configured friction words before turning on a person or group
 * pause watch when any involved mailbox is currently paused.
 */
export function requestPersonWatchWhilePaused(
  target: Pick<PausedPersonTarget, "name" | "isGroup" | "accounts">
): Promise<boolean> {
  const state = readMailPauseState();
  const now = new Date();
  let maxWords = 0;
  let paused = false;
  for (const account of target.accounts) {
    const words = watchWordsForPrompt(state, account, now);
    if (words > maxWords) maxWords = words;
    if (mailPauseVerdictForAccount(state, account, now).paused) paused = true;
  }
  if (maxWords <= 0) return Promise.resolve(true);
  const menuItem = mailSay(paused ? "hoursStatusGetEarlyTakes" : "hoursMenuToGetEarly");
  return requestUnpauseChallenge(maxWords, {
    title: mailSay(target.isGroup ? "watchGroupChallengeTitle" : "watchPersonChallengeTitle"),
    lead: target.isGroup
      ? mailSay("watchGroupChallengeLead")
      : mailSay("watchPersonChallengeLead", { name: target.name }),
    confirm: mailSay("watchPeopleChallengeConfirm"),
    hint: mailSay("watchChallengeHint", { item: menuItem }),
  });
}

/**
 * Toggle allowing a person or group through while paused.
 * Turning off is always immediate; turning on while paused runs the friction gate first.
 */
export async function togglePersonWatchWithChallenge(
  target: PausedPersonTarget
): Promise<boolean> {
  if (isPersonWatchedWhilePaused(target.key)) {
    unwatchPersonWhilePaused(target.key);
    sayDone(
      target.isGroup
        ? mailSay("watchGroupWhilePausedDisabled")
        : mailSay("watchPersonWhilePausedDisabled", { name: target.name })
    );
    return false;
  }
  const ok = await requestPersonWatchWhilePaused(target);
  if (!ok) return false;
  watchPersonWhilePaused(target);
  sayDone(
    target.isGroup
      ? mailSay("watchGroupWhilePausedEnabled")
      : mailSay("watchPersonWhilePausedEnabled", { name: target.name })
  );
  return true;
}

/** Pause-watch state and post-send recorder for ComposeView. */
export function useComposePauseWatch(from: string) {
  const [watchWhilePaused, setWatchWhilePausedRaw] = React.useState(false);
  const pauseState = useMailPauseState();
  const hasPause = accountHasPauseControl(pauseState, from);
  const prevFromRef = React.useRef(from);
  // Switching From to a mailbox with no pause control, or to a paused mailbox
  // with friction, clears the tick so it cannot survive or bypass the gate.
  React.useEffect(() => {
    const prev = prevFromRef.current;
    prevFromRef.current = from;
    if (!watchWhilePaused) return;
    if (!hasPause || (prev !== from && watchWordsForPrompt(pauseState, from, new Date()) > 0)) {
      setWatchWhilePausedRaw(false);
    }
  }, [from, hasPause, pauseState, watchWhilePaused]);
  const canWatchWhilePaused = hasPause;
  const setWatchWhilePaused = React.useCallback(
    (next: boolean) => {
      if (!next) {
        setWatchWhilePausedRaw(false);
        return;
      }
      void requestWatchWhilePaused(from).then((ok) => {
        if (ok) setWatchWhilePausedRaw(true);
      });
    },
    [from]
  );
  const recordSentWatch = React.useCallback(
    (sent: {
      account: string;
      threadId?: string;
      rfcMessageId?: string;
      subject: string;
      to: string[];
    }) => {
      if (!watchWhilePaused) return;
      watchThreadWhilePaused(sent);
    },
    [watchWhilePaused]
  );
  return {
    watchWhilePaused,
    setWatchWhilePaused,
    canWatchWhilePaused,
    recordSentWatch,
  };
}
