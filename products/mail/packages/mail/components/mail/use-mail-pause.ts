"use client";

import { MAIL_PAUSE_KEY as KEY } from "@/lib/mail/storage-keys";
import { diagEvent, diagHours, diagTime, mailboxNumber } from "@/lib/mail/diagnostics";
import * as React from "react";

import {
  MAIL_PAUSE_DEFAULT,
  fetchEarlyEnd,
  mailPauseVerdict,
  normaliseWatchWords,
  pauseAccountKey,
  readPauseState,
  type MailAccountPause,
  type MailPauseState,
  type MailPauseVerdict,
  type MailQuietWindow,
  type WatchWordsSetting,
} from "@/lib/mail/quiet-hours";
import { normaliseUnpauseWords } from "@/lib/mail/unpause-friction";

/**
 * Whether this mailbox is fetching, and the switch that says otherwise.
 *
 * Kept on the machine rather than with the mailbox: it is about the reader's
 * morning, not about their account, and a mailbox open on a second computer
 * is a second reader's morning to decide.
 *
 * The clock is watched as well as the switch — a window that ends at noon
 * has to start fetching at noon without anybody pressing anything, and a
 * verdict computed once at render would be the answer to a question asked
 * an hour ago.
 *
 * All is the default scope. A mailbox can hold a pause of its own, and
 * hours of its own, on top of that.
 */
export const MAIL_PAUSE_EVENT = "redd-plan-mail-pause-changed";

function read(): MailPauseState {
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? readPauseState(JSON.parse(raw)) : MAIL_PAUSE_DEFAULT;
  } catch {
    return MAIL_PAUSE_DEFAULT;
  }
}

function write(state: MailPauseState): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* private mode — the switch then lasts as long as the window does */
  }
  window.dispatchEvent(new Event(MAIL_PAUSE_EVENT));
}

function withAccountRow(
  state: MailPauseState,
  email: string,
  patch: (row: MailAccountPause) => MailAccountPause | undefined
): MailPauseState {
  const key = pauseAccountKey(email);
  const current = state.accounts?.[key] ?? {};
  const nextRow = patch(current);
  const accounts = { ...state.accounts };
  if (
    !nextRow ||
    (!nextRow.pausedUntil &&
      nextRow.quietHours == null &&
      nextRow.unpauseWords == null &&
      nextRow.watchWords === undefined &&
      !nextRow.fetchEarlyUntil)
  ) {
    delete accounts[key];
  } else {
    accounts[key] = nextRow;
  }
  const next: MailPauseState = { ...state };
  if (Object.keys(accounts).length) next.accounts = accounts;
  else delete next.accounts;
  return next;
}

/**
 * Give one mailbox hours of its own, from outside the pause menu: the
 * rhythm asked for when a mailbox is connected (account-rhythm.ts). An
 * empty list is hours of its own that are none — fetching around the
 * clock, whatever All's hours say.
 */
export function setAccountQuietHours(email: string, windows: MailQuietWindow[]): void {
  write(withAccountRow(read(), email, (row) => ({ ...row, quietHours: windows })));
}

/** Words to type before new mail can come in out of hours. 0 is none. */
export function readMailUnpauseWords(): number {
  return read().unpauseWords ?? 0;
}

/**
 * Set those words from outside the pause menu: the question asked when a
 * mailbox is connected. One number for every mailbox, as in the menu.
 */
export function setMailUnpauseWords(count: number): MailPauseState {
  const { unpauseWords, ...rest } = read();
  void unpauseWords;
  const words = normaliseUnpauseWords(count);
  // Every account's: their own go, as "Changes here apply to all" says.
  const accounts = Object.fromEntries(
    Object.entries(rest.accounts ?? {})
      .map(([key, row]) => {
        const { unpauseWords: _own, ...kept } = row;
        return [key, kept] as const;
      })
      .filter(([, row]) => row.pausedUntil || row.quietHours != null || row.watchWords !== undefined)
  );
  const base: MailPauseState = { ...rest };
  if (Object.keys(accounts).length) base.accounts = accounts;
  else delete base.accounts;
  const next: MailPauseState = words ? { ...base, unpauseWords: words } : base;
  write(next);
  return next;
}

/** One account's own words to type before new mail comes in early. */
export function setMailUnpauseWordsFor(email: string, count: number): MailPauseState {
  const next = withAccountRow(read(), email, (row) => ({ ...row, unpauseWords: normaliseUnpauseWords(count) }));
  write(next);
  return next;
}

/**
 * Words to type before letting one conversation's replies come through while paused.
 * Pass `"default"` to restore the automatic default (`min(5, mainWords)`).
 * With an account, sets that account's own value; without, applies to every account.
 */
export function setMailWatchWords(
  setting: WatchWordsSetting | "default",
  account?: string | null
): MailPauseState {
  const clean = setting === "default" ? undefined : (normaliseWatchWords(setting) ?? 0);
  if (account) {
    const next = withAccountRow(read(), account, (row) => {
      if (clean === undefined) {
        const { watchWords: _drop, ...rest } = row;
        void _drop;
        return rest;
      }
      return { ...row, watchWords: clean };
    });
    write(next);
    return next;
  }
  const { watchWords: _prev, ...rest } = read();
  void _prev;
  const accounts = Object.fromEntries(
    Object.entries(rest.accounts ?? {})
      .map(([key, row]) => {
        const { watchWords: _own, ...kept } = row;
        return [key, kept] as const;
      })
      .filter(([, row]) => row.pausedUntil || row.quietHours != null || row.unpauseWords != null || row.fetchEarlyUntil)
  );
  const base: MailPauseState = { ...rest };
  if (Object.keys(accounts).length) base.accounts = accounts;
  else delete base.accounts;
  const next: MailPauseState = clean === undefined ? base : { ...base, watchWords: clean };
  write(next);
  return next;
}

/** Current pause state from localStorage, or the default when none is set. */
export function readMailPauseState(): MailPauseState {
  return read();
}

/**
 * Lightweight pause state subscription with no clock interval, for controls
 * that only need to know whether a mailbox is paused or has pause hours.
 */
export function useMailPauseState(): MailPauseState {
  const [state, setState] = React.useState<MailPauseState>(read);
  React.useEffect(() => {
    setState(read());
    const onChanged = () => setState(read());
    window.addEventListener(MAIL_PAUSE_EVENT, onChanged);
    window.addEventListener("storage", onChanged);
    return () => {
      window.removeEventListener(MAIL_PAUSE_EVENT, onChanged);
      window.removeEventListener("storage", onChanged);
    };
  }, []);
  return state;
}

export function useMailPause(): {
  state: MailPauseState;
  verdict: MailPauseVerdict;
  now: Date;
  /**
   * Pause until this moment. No address is All. An address is that mailbox.
   */
  /** `from`: where it was asked, for the log ("menu: rest of today"). */
  pauseUntil: (until: number, account?: string | null, from?: string) => void;
  /** Clear the pause on All, or on one mailbox. Hours stay. */
  resume: (account?: string | null) => void;
  /**
   * New mail for a while (FETCH_EARLY_MINUTES), during hours that pause it.
   * The hours stay, and pause it again after.
   */
  getEarly: (account?: string | null) => void;
  /** End new mail got early now: the hours pause it again. */
  endEarly: (account?: string | null) => void;
  setQuietHours: (windows: MailQuietWindow[], account?: string | null) => void;
  /** True: this mailbox uses All's hours again. */
  setFollowAllHours: (account: string, follow: boolean) => void;
  /**
   * Words to type before ending a pause early. 0 is none. With an account,
   * that account's own; without, every account's (their own go).
   */
  setUnpauseWords: (count: number, account?: string | null) => void;
} {
  const [state, setState] = React.useState<MailPauseState>(MAIL_PAUSE_DEFAULT);
  // The clock, as a minute that changes. Rendering on it is what makes a
  // window that ends at noon end at noon.
  const [minute, setMinute] = React.useState(() => Date.now());

  React.useEffect(() => {
    setState(read());
    const onChanged = () => setState(read());
    window.addEventListener(MAIL_PAUSE_EVENT, onChanged);
    // Another window of the same app: the switch is one mailbox's, not one
    // window's.
    window.addEventListener("storage", onChanged);
    const tick = window.setInterval(() => setMinute(Date.now()), 30_000);
    return () => {
      window.removeEventListener(MAIL_PAUSE_EVENT, onChanged);
      window.removeEventListener("storage", onChanged);
      window.clearInterval(tick);
    };
  }, []);

  const now = React.useMemo(() => new Date(minute), [minute]);
  const verdict = React.useMemo(
    () => mailPauseVerdict(state, now),
    [state, now]
  );

  return {
    state,
    verdict,
    now,
    pauseUntil: (until, account, from) => {
      diagEvent("pause set", { mailbox: account ? mailboxNumber(account) : "all", until: diagTime(until), from: from ?? "unknown" });
      if (!account) {
        const next = { ...read(), pausedUntil: until };
        write(next);
        setState(next);
        return;
      }
      const next = withAccountRow(read(), account, (row) => ({
        ...row,
        pausedUntil: until,
      }));
      write(next);
      setState(next);
    },
    /*
      Resuming clears the pause, and only the pause. Quiet hours are a
      standing arrangement — ending this morning's mute must not cancel
      every night from here on.
    */
    resume: (account) => {
      diagEvent("pause ended", { mailbox: account ? mailboxNumber(account) : "all" });
      if (!account) {
        const { pausedUntil, ...rest } = read();
        void pausedUntil;
        write(rest);
        setState(rest);
        return;
      }
      const next = withAccountRow(read(), account, (row) => {
        const { pausedUntil, ...rest } = row;
        void pausedUntil;
        return rest;
      });
      write(next);
      setState(next);
    },
    getEarly: (account) => {
      const until = fetchEarlyEnd(new Date());
      diagEvent("new mail early", { mailbox: account ? mailboxNumber(account) : "all", until: diagTime(until) });
      if (!account) {
        const next = { ...read(), fetchEarlyUntil: until };
        write(next);
        setState(next);
        return;
      }
      const next = withAccountRow(read(), account, (row) => ({ ...row, fetchEarlyUntil: until }));
      write(next);
      setState(next);
    },
    /*
      The mailbox's own early time, or else All's: whichever lets this
      mailbox fetch now. Back to the hours takes no words.
    */
    endEarly: (account) => {
      diagEvent("new mail early ended", { mailbox: account ? mailboxNumber(account) : "all" });
      const current = read();
      const own = account ? current.accounts?.[pauseAccountKey(account)]?.fetchEarlyUntil : undefined;
      if (account && own) {
        const next = withAccountRow(current, account, (row) => {
          const { fetchEarlyUntil, ...rest } = row;
          void fetchEarlyUntil;
          return rest;
        });
        write(next);
        setState(next);
        return;
      }
      const { fetchEarlyUntil, ...rest } = current;
      void fetchEarlyUntil;
      write(rest);
      setState(rest);
    },
    setQuietHours: (windows, account) => {
      diagEvent("new-mail hours set", { mailbox: account ? mailboxNumber(account) : "all", quiet: diagHours(windows) });
      if (!account) {
        const next = { ...read(), quietHours: windows };
        write(next);
        setState(next);
        return;
      }
      const next = withAccountRow(read(), account, (row) => ({
        ...row,
        quietHours: windows,
      }));
      write(next);
      setState(next);
    },
    setUnpauseWords: (count, account) =>
      setState(account ? setMailUnpauseWordsFor(account, count) : setMailUnpauseWords(count)),
    setFollowAllHours: (account, follow) => {
      diagEvent("new-mail hours follow all", { mailbox: mailboxNumber(account), follow });
      const next = withAccountRow(read(), account, (row) => {
        if (follow) {
          const { quietHours, ...rest } = row;
          void quietHours;
          return rest;
        }
        return { ...row, quietHours: row.quietHours ?? [] };
      });
      write(next);
      setState(next);
    },
  };
}
