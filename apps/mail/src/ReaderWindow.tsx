/**
 * The standalone shell around a reader window (`?reader=1`).
 *
 * All it owns is the list of connected mailboxes, read the same way App.tsx
 * reads it — the interface needs it for the From picker on a reply. The
 * window renders nothing until the read answers; reading the store is quick,
 * and a spinner would flash and say nothing.
 */

import * as React from "react";

import { ComposeDraftWindow } from "@/components/mail/ComposeDraftWindow";
import { PersonReaderWindow } from "@/components/mail/PersonReaderWindow";
import { ReplyReaderWindow } from "@/components/mail/ReplyReaderWindow";
import { ThreadReaderWindow } from "@/components/mail/ThreadReaderWindow";
import { UnpauseChallengeHost } from "@/components/mail/UnpauseChallenge";
import { mailStore } from "@/lib/mail/store";
import type { MailStoreProvider } from "@/lib/mail/store/types";

import { DEMO_MAILBOXES } from "./demo/data";
import { isDemoMode } from "./demo/mode";
import { EMPTY_OWN_IDENTITY, getOwnIdentity, mergeOwnAddresses } from "./own-identity";
import { storedExchangeOwnAddresses } from "@/lib/mail/exchange-own-addresses";
import { setMailAvatars } from "@/lib/mail/team-avatars";
import { setOwnMailIdentity } from "@/lib/own-addresses";
import { useTeamAvatars } from "@/team-shell";

const OWNER_ID = "local";
const PROVIDERS: MailStoreProvider[] = ["gmail", "outlook", "exchange"];

export function ReaderWindow({
  account,
  threadId,
  name,
  email,
  subject,
  person,
  draft,
  reply,
}: {
  account: string;
  threadId: string;
  name: string;
  email: string;
  subject: string;
  /** A person's key: their mail in the window rather than one thread. */
  person?: string;
  /** A new message's stored draft: a composer in the window. */
  draft?: string;
  /** The thread's reply alone: see ReplyReaderWindow. */
  reply?: boolean;
}) {
  const [accounts, setAccounts] = React.useState<string[] | null>(null);
  const teamAvatars = useTeamAvatars();
  React.useEffect(() => {
    if (teamAvatars) setMailAvatars(teamAvatars);
  }, [teamAvatars]);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (isDemoMode()) {
        if (!cancelled) setAccounts(DEMO_MAILBOXES.map((m) => m.email));
        return;
      }
      try {
        const perProvider = await Promise.all(
          PROVIDERS.map((provider) =>
            mailStore().accounts.listForOwner(provider, OWNER_ID)
          )
        );
        if (cancelled) return;
        // Every connected mailbox, the shown ones first: a message can go
        // from a hidden mailbox too (see sendFromAccounts).
        const rows = perProvider.flat();
        /*
          Which addresses are yours, as the main window knows them (App.tsx):
          the mailboxes, the aliases set in Settings, and what an Exchange
          mailbox sends as. Without them an alias of yours read as somebody
          else in the heading: "Name, you@alias.example and 1 more" where the
          main window said "me, Name" (Ulrik, 2026-12-03). Before the thread
          draws: the heading asks at its first render.
        */
        const identity = await getOwnIdentity().catch(() => EMPTY_OWN_IDENTITY);
        const exchange = PROVIDERS.indexOf("exchange");
        const aliases = await storedExchangeOwnAddresses(
          (perProvider[exchange] ?? []).map((row) => row.email.toLowerCase())
        ).catch(() => [] as string[]);
        if (cancelled) return;
        setOwnMailIdentity({
          addresses: mergeOwnAddresses(rows.map((row) => row.email), [...identity.addresses, ...aliases]),
          domains: identity.domains,
        });
        setAccounts([
          ...rows.filter((row) => row.inMailTab),
          ...rows.filter((row) => !row.inMailTab),
        ].map((row) => row.email));
      } catch {
        // The window still works on its one mailbox; only the From picker
        // has less to offer.
        if (!cancelled) setAccounts([account]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [account]);

  if (accounts === null) return null;

  const content = draft ? (
    <ComposeDraftWindow
      draftKey={draft}
      accounts={accounts.length ? accounts : account ? [account] : []}
      subject={subject}
    />
  ) : reply ? (
    <ReplyReaderWindow
      account={account}
      threadId={threadId}
      accounts={accounts.length ? accounts : [account]}
      subject={subject}
    />
  ) : person ? (
    <PersonReaderWindow
      personKey={person}
      accounts={accounts.length ? accounts : account ? [account] : []}
    />
  ) : (
    <ThreadReaderWindow
      account={account}
      threadId={threadId}
      accounts={accounts.length ? accounts : [account]}
      name={name}
      email={email}
      subject={subject}
    />
  );

  return (
    <>
      {content}
      <UnpauseChallengeHost />
    </>
  );
}
