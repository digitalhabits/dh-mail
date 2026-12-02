"use client";

/*
 * Part of MailPage's markup, moved out of MailPage.tsx.
 *
 * Each component reads the page's slices that it needs (see
 * mail-page-slices.tsx). Markup it shares with the rest of the page
 * comes in as props. The JSX is MailPage's own, word for word.
 */

import { usePageAccounts, usePageActions, usePageCompose, usePageLayout, usePageList, usePageReader } from "@/components/mail/mail-page-slices";
import { useMailT } from "@/lib/mail/i18n";
import { ScheduledMessageView, useOpenHeldMessage } from "@/components/mail/ScheduledMessageView";
import { HiddenMailboxesNotice } from "@/components/mail/mail-thread-list";
import type { MailboxHideControls } from "@/components/mail/use-mailbox-hide";
import { ComposeView } from "@/components/mail/ComposeView";
import { ThreadPane } from "@/components/mail/ThreadPane";
import { SelectionPane } from "@/components/mail/SelectionPane";
import { toast } from "@/lib/mail/toast";
import { openMailReplyWindow } from "@/lib/mail/reader-window";
import { mailHasTeamRecords } from "@/lib/mail/product-flavor";
import { rowStandsFor, threadKey } from "@/lib/mail/thread-copies";
import type { ReaderPlace } from "@/components/mail/use-thread-pane";
import { MailRestPanel } from "@/components/mail/MailRestPanel";
import { findCachedThread } from "@/lib/mail/list-cache";
import { isMailPersonPinned, personOfOpenThread } from "@/lib/mail/person-pins";
import { PersonPane } from "@/components/mail/PersonPane";
import type { PersonRow } from "@/lib/mail/person-participants";
import { patchCachedThreads, isMailboxScopeOne } from "@/components/mail/mail-list-state";
import {
  draftsInView,
  landAfterThreadDraftDiscarded,
  openDraftAfter,
  focusDraftRow,
  openDraftRow,
  providerDraftRefFor,
} from "@/components/mail/draft-opening";
import { discardDraftRows } from "@/components/mail/draft-discard-batch";
import {
  clearDraftSelection,
  draftRowKey,
  useDraftSelection,
} from "@/components/mail/draft-selection";
import { DraftsSelectionPane } from "@/components/mail/DraftsSelectionPane";
import { rowAfterSelection, selectedInOrder } from "@/lib/mail/multi-select";
import type { MailDraftRow, MailThreadSummary } from "@/lib/mail/types";

/** What the reading pane holds: a composer, a thread, a person, or the rest picture. */

/**
 * The person's page, in Stacks — unless a scheduled message was opened
 * over it. With Stacks on, a person is nearly always picked. If their page
 * stands in front of the scheduled message, a click on its row in the
 * Scheduled group opens it out of sight.
 */
function showsPerson(
  viewMode: string,
  person: PersonRow | null | undefined,
  openHeld: unknown
): person is PersonRow {
  return viewMode === "people" && Boolean(person) && !openHeld;
}

/**
 * Where the open thread is in the list on screen, for the bar over the
 * whole window: the same rows, in the same order, that Down and Up walk
 * (use-mail-window-keys).
 */
function readerPlaceIn(
  rows: MailThreadSummary[],
  selected: { account: string; threadId: string },
  openThread: (t: MailThreadSummary) => void
): ReaderPlace | undefined {
  const index = rows.findIndex((t) => rowStandsFor(t, selected));
  if (index < 0) return undefined;
  return {
    index,
    count: rows.length,
    onStep: (direction) => {
      const target = rows[index + direction];
      if (target) openThread(target);
    },
  };
}

export function ReadingPaneContent({
  hide,
  sendFrom,
}: {
  /** Mailboxes hidden for now: with none showing, the pane says so. */
  hide?: MailboxHideControls;
  /** What From offers: every mailbox, the hidden ones too (sendFromAccounts). */
  sendFrom: string[];
}) {
  const t = useMailT();
  const pageList = usePageList();
  const { accountEmails, mailboxScopeEmails } = usePageAccounts();
  const { actOnSelection, archive, archivePerson, askDeleteForever, markThreadInPeople, markUnread, moveToFolder, moveToInbox, purgeFrom, restoreFromTrash, rowMenuActions, togglePersonPin, setThreadJunk, snooze, snoozeSelection, togglePin, toggleRead, trash, trashPerson, unsnooze } = usePageActions();
  const { activeFolder, clearMultiSelection, debouncedSearch, folders, hereNow, inJunkView, inTrashView, listCacheKey, multiSelectedCount, pinKeySet, pins, scheduleSentRefreshForAccount, highlightTerms, personRows, selectedThreadsNow, setThreads, tab, threads, viewMode, viewerId } = usePageList();
  const { adjustZoom, listCollapsed, phone, setListCollapsed, zoom } = usePageLayout();
  const { closeCompose, composeSeed, composing, drafts, draftsAccount, draftsView, editAsNewFromSource, floatingReply, forwardStarted, pendingForward, refreshDrafts, setFloatingCompose, setFloatingReply, startCompose } = usePageCompose();
  const { openThread, pendingRowAction, selected, selectedPerson, selectedRow, setPendingRowAction, setSelected, setSelectedPersonKey } = usePageReader();
  // A scheduled message opened from the list, while no thread is open.
  const openHeld = useOpenHeldMessage(pageList.heldMessages, Boolean(selected), selectedPerson?.key, `${listCacheKey}|${tab}`);
  const draftSelection = useDraftSelection();
  // For the Drafts view: a discarded draft opens the next one.
  const draftRows = draftsInView(drafts, draftsAccount, debouncedSearch).filter(
    (row) => !draftSelection.hidden.has(draftRowKey(row))
  );
  const draftOpeners = {
    setSelected,
    setSelectedPersonKey,
    startCompose,
    closeCompose,
  };
  // Several drafts held: they, not a draft, are what the keys act on.
  if (draftsView && draftSelection.keys.size > 1) {
    const isHeld = (row: MailDraftRow) =>
      draftSelection.keys.has(draftRowKey(row));
    return (
      <DraftsSelectionPane
        count={draftSelection.keys.size}
        onClear={clearDraftSelection}
        onDiscard={() => {
          const held = selectedInOrder(
            draftRows,
            new Set(draftSelection.keys),
            draftRowKey
          );
          const next = rowAfterSelection(draftRows, isHeld);
          clearDraftSelection();
          void discardDraftRows(held, refreshDrafts);
          if (next) {
            openDraftRow(next, draftOpeners, { keepFocus: true });
            focusDraftRow(next.id);
          }
          else {
            closeCompose();
            setSelected(null);
          }
        }}
      />
    );
  }
  return (
    composing ? (
          <ComposeView
            /*
              One composer per message.

              The hydrate that reads the draft runs on mount and nowhere
              else, so without this a second draft clicked in the list set
              a new seed under a composer that never looked at it — the
              first draft stayed on screen and the list appeared to stop
              answering. The key is the message: a different draft is a
              different composer, and every new blank one is the same one,
              so New email twice does not throw away what was typed.

              What was in the old one is not lost — unmounting writes it.
            */
            key={composeSeed?.draftKey ?? "compose-new"}
            accounts={sendFrom}
            scope={mailboxScopeEmails}
            zoom={zoom}
            onZoomAdjust={adjustZoom}
            focusMode={listCollapsed}
            onToggleFocus={phone ? undefined : () => setListCollapsed((v) => !v)}
            onClose={closeCompose}
            onDiscarded={
              draftsView
                ? () => {
                    const key = composeSeed?.draftKey;
                    openDraftAfter(draftRows, (row) => row.id === key, draftOpeners, accountEmails);
                    refreshDrafts();
                  }
                : undefined
            }
            // A floating card is a second window's worth of screen. A
            // phone has none to spare.
            onFloat={
              phone
                ? undefined
                : (draftKey) => {
                    closeCompose();
                    setFloatingCompose(draftKey);
                  }
            }
            onSent={scheduleSentRefreshForAccount}
            onUndoSend={(draftKey) =>
              startCompose({
                to: [],
                subject: "",
                continuedFromLabel: "",
                draftKey,
              })
            }
            seed={composeSeed}
          />
        ) : multiSelectedCount ? (
          <SelectionPane
            count={multiSelectedCount}
            conversations={selectedThreadsNow().length}
            people={viewMode === "people"}
            onArchive={() => void actOnSelection("archive")}
            onDelete={() => void actOnSelection("trash")}
            onSnooze={(untilIso) => {
              snoozeSelection(untilIso);
            }}
            onCancelSnooze={
              selectedThreadsNow().some((th) => th.snoozedUntil)
                ? () => {
                    for (const th of selectedThreadsNow()) if (th.snoozedUntil) void unsnooze(th);
                    clearMultiSelection();
                  }
                : undefined
            }
            onDeleteForever={
              askDeleteForever ? () => askDeleteForever(selectedThreadsNow()) : undefined
            }
            inTrash={purgeFrom === "trash"}
            onClear={clearMultiSelection}
          />
        ) : selected ? (
          <>
            <ThreadPane
              key={`${threadKey(selected)}|${selected.focusMessageId ?? ""}`}
              account={selected.account}
              accounts={sendFrom}
              oneMailbox={isMailboxScopeOne(mailboxScopeEmails, accountEmails)}
              threadId={selected.threadId}
              focusMessageId={selected.focusMessageId}
              readerPlace={readerPlaceIn(pageList.screenThreadOrderRef.current, selected, openThread)}
              /* No way back to the person's threads here: an open stack
                 shows them in the list, the open one marked (person-stack). */
              searchTerms={highlightTerms}
              zoom={zoom}
              onZoomAdjust={adjustZoom}
              focusMode={listCollapsed}
              onToggleFocus={phone ? undefined : () => setListCollapsed((v) => !v)}
              onArchive={() => void archive(selected)}
              onMoveToInbox={() => void moveToInbox(selected)}
              here={hereNow}
              /*
                The pane names what it shows, and it must agree with the row
                the reader can see is selected.

                Backspace in the reader has taken a conversation that was
                neither open nor selected. Until that is understood, the two
                are checked against each other and a delete that does not
                match is refused rather than done: a wrong delete is the one
                mistake here that costs somebody their mail.
              */
              onTrash={(shown) => {
                if (threadKey(shown) !== threadKey(selected)) {
                  console.error(
                    `[mail] refused a delete: the reader named ${threadKey(
                      shown
                    )} but ${threadKey(selected)} is selected`
                  );
                  // The same words the delete's own failure uses. Not a new
                  // i18n key for a state that should never be reached.
                  toast.error("Couldn't delete");
                  return;
                }
                void trash(shown, "reader");
              }}
              inTrash={inTrashView}
              fromDrafts={draftsView}
              // The provider's draft behind this thread, as the list has it.
              draftRef={draftsView ? providerDraftRefFor(draftRows, selected) : undefined}
              /*
                In the Drafts view the draft is the reason this pane is
                open. Once it is gone the pane holds either an empty
                conversation — a provider draft has no messages behind it
                — or a thread the reader never asked to read. So the next
                draft opens instead, as a delete in the inbox lands on the
                next conversation.
              */
              onDraftDiscarded={
                draftsView
                  ? () =>
                      landAfterThreadDraftDiscarded({
                        rows: draftRows,
                        thread: selected,
                        open: draftOpeners,
                        refresh: refreshDrafts,
                        accounts: accountEmails,
                      })
                  : undefined
              }
              onRestore={() => void restoreFromTrash(selected)}
              onDeleteForever={
                askDeleteForever
                  ? () =>
                      askDeleteForever([
                        { account: selected.account, threadId: selected.threadId },
                      ])
                  : undefined
              }
              inJunk={inJunkView}
              onJunk={() => void setThreadJunk(selected, true)}
              onNotJunk={() => void setThreadJunk(selected, false)}
              onMoveToFolder={(folderName, create) =>
                moveToFolder(selected, folderName, create)
              }
              folders={folders}
              onSnooze={(untilIso) => void snooze(selected, untilIso)}
              onCancelSnooze={
                selectedRow?.snoozedUntil
                  ? () => void unsnooze(selected)
                  : undefined
              }
              snoozedUntil={selectedRow?.snoozedUntil}
              unread={Boolean(selectedRow?.unread)}
              onToggleUnread={() => {
                // The same rule as the quick action on the row: read becomes
                // unread, unread becomes read. A thread opened from somewhere
                // the list does not hold — a search hit, a deep link — has no
                // row to read a state off, and marking it unread is the only
                // move that makes sense there.
                if (selectedRow) void toggleRead([selectedRow], "it");
                else void markUnread(selected);
              }}
              onTogglePin={() => {
                // In the people view the pin is the person's.
                const person =
                  viewMode === "people"
                    ? personOfOpenThread(personRows, selectedPerson, selected)
                    : null;
                if (person) {
                  togglePersonPin(person);
                  return;
                }
                /*
                  A pin is kept by the list row's summary. A thread opened
                  from a search hit or a deep link has no row here, so
                  there is nothing to pin it as; say so rather than nothing.

                  A thread that is already pinned always has one, though —
                  the summary the pin itself kept — and it is not always in
                  the list. Archive a pinned thread and it leaves the flow
                  list; the band goes on drawing it from that summary. The
                  pin button then had no row to work from and refused,
                  telling the reader to open from the list a thread that was
                  open and in the list. It could not be unpinned, and so it
                  could not be got rid of at all.
                */
                const mine = (t: { account: string; threadId: string }) =>
                  t.account === selected.account &&
                  t.threadId === selected.threadId;
                /*
                  And failing both, any list this viewer has already read.

                  A thread older than the page the list has loaded is in
                  none of them but the cache. Without the cache, pinning it
                  is refused. A thread unpinned from there also cannot be
                  pinned again, because the pin's own summary goes with the
                  pin.
                */
                const row =
                  selectedRow ??
                  pins.find(mine)?.summary ??
                  findCachedThread(viewerId, mine);
                if (row) togglePin(row);
                else toast("Open it from the list to pin it");
              }}
              pinned={(() => {
                const person =
                  viewMode === "people"
                    ? personOfOpenThread(personRows, selectedPerson, selected)
                    : null;
                return person
                  ? isMailPersonPinned(person.key)
                  : pinKeySet.has(threadKey(selected));
              })()}
              forwardMessageId={
                pendingForward &&
                pendingForward.account === selected.account &&
                pendingForward.threadId === selected.threadId
                  ? pendingForward.messageId
                  : undefined
              }
              onForwardStarted={forwardStarted}
              pendingAction={
                pendingRowAction &&
                pendingRowAction.account === selected.account &&
                pendingRowAction.threadId === selected.threadId
                  ? pendingRowAction.action
                  : undefined
              }
              onPendingActionDone={() => setPendingRowAction(null)}
              refreshToken={selectedRow?.lastAt}
              messageCount={selectedRow?.messageCount}
              inPeople={selected.inPeople}
              showAddToPeople={mailHasTeamRecords() && !selected.inPeople}
              counterpartName={
                threads.find((t) => threadKey(t) === threadKey(selected))
                  ?.fromName ?? ""
              }
              counterpartEmail={
                threads.find((t) => threadKey(t) === threadKey(selected))
                  ?.fromEmail ?? ""
              }
              onSent={scheduleSentRefreshForAccount}
              onFloatReply={
                phone
                  ? undefined
                  : (opts) => {
                      const card = () =>
                        setFloatingReply({
                          account: selected.account,
                          threadId: selected.threadId,
                          full: opts?.full,
                        });
                      // "Fill the window" stays a card over this window.
                      if (opts?.full) return card();
                      // In the desktop app the reply pops out into a window
                      // of its own that stays on top
                      // (ReplyReaderWindow). Elsewhere, and if the
                      // window will not open, it is the card.
                      void openMailReplyWindow({
                        account: selected.account,
                        threadId: selected.threadId,
                        subject: selectedRow?.subject ?? "",
                      })
                        .then((opened) => {
                          if (!opened) card();
                        })
                        .catch((err: unknown) => {
                          console.error("reply window:", err);
                          card();
                        });
                    }
              }
              replyFloating={
                floatingReply?.account === selected.account &&
                floatingReply?.threadId === selected.threadId
              }
              onUnfloatReply={() => setFloatingReply(null)}
              onEditAsNew={(message, subject) =>
                void editAsNewFromSource(selected.account, subject, message)
              }
              onChatPromoted={(chat) => {
                setThreads((current) => {
                  const next = current.map((t) =>
                    threadKey(t) === threadKey(selected)
                      ? { ...t, chat }
                      : t
                  );
                  patchCachedThreads(viewerId, listCacheKey, next);
                  return next;
                });
              }}
              onChatThreadChanged={(nextThreadId, chat, focusMessageId) => {
                const prev = selected;
                setThreads((current) => {
                  const next = current.map((t) => {
                    if (
                      t.account === prev.account &&
                      t.threadId === prev.threadId
                    ) {
                      return {
                        ...t,
                        threadId: nextThreadId,
                        chat,
                        subject: chat.subject,
                      };
                    }
                    return t;
                  });
                  // Drop a duplicate row if the new part id was already listed.
                  const seen = new Set<string>();
                  const deduped = next.filter((t) => {
                    const k = threadKey(t);
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                  });
                  patchCachedThreads(viewerId, listCacheKey, deduped);
                  return deduped;
                });
                // The pane is keyed by thread and focus, so setting the
                // focus is what reopens it at that message. Cleared when
                // there is none: a seam opens its part at the newest
                // message, and a stale focus would drag it elsewhere.
                setSelected((current) =>
                  current
                    ? { ...current, threadId: nextThreadId, focusMessageId }
                    : current
                );
              }}
              onRecordsChanged={() => markThreadInPeople(selected)}
            />
          </>
        ) : showsPerson(viewMode, selectedPerson, openHeld) ? (
          <PersonPane
            row={selectedPerson}
            onOpenThread={openThread}
            zoom={zoom}
            onZoomAdjust={adjustZoom}
            onArchiveAll={() => void archivePerson(selectedPerson)}
            onDeleteAll={() => void trashPerson(selectedPerson)}
            onToggleRead={(rows, label) => void toggleRead(rows, label)}
            onArchiveThread={(t) => void archive(t)}
            onTrashThread={(t) => void trash(t)}
            onDeleteForever={askDeleteForever}
            inTrash={purgeFrom === "trash"}
            // The list row's right-click menu on each card, and what it does.
            menuFor={rowMenuActions}
            onSnoozeThread={(thread, until) => void snooze(thread, until)}
            onUnsnoozeThread={(thread) => void unsnooze(thread)}
            onTogglePin={togglePin}
            pinnedKeys={pinKeySet}
            place={
              activeFolder
                ? activeFolder.name
                : tab === "trash"
                  ? t("viewTrash")
                  : tab === "junk"
                    ? t("viewJunk")
                    : tab === "archived"
                      ? t("viewArchived")
                      : tab === "sent"
                        ? t("viewSent")
                        : tab === "snoozed"
                          ? t("viewSnoozed")
                          : undefined
            }
          />
        ) : !accountEmails.length ? (
          <NoMailboxPane hide={hide} />
        ) : openHeld ? (
          <ScheduledMessageView held={openHeld} />
        ) : (
          /*
            No spinner here while the list loads.

            This pane holds the message being read, and nothing is being
            read yet — so a spinner here spins about somebody else's wait.
            During a search, three of them run at once. The list is where
            the wait belongs: it is the list that is filling up. What stands
            here instead is the same thing that stands here when nothing is
            open, which is the truth of it.
          */
          <MailRestPanel />
        )
  );
}

/**
 * The reading pane with no mailbox showing.
 *
 * Every mailbox can be hidden, by its schedule or by hand. Then "No mailbox
 * connected yet" is false: the mailboxes are there, and the reader chose
 * when to see them. With the list folded away, this pane is the only thing
 * on screen. So a hidden mailbox gets the list's own notice,
 * with its way to show one now, and only none at all gets "connect one".
 */
function NoMailboxPane({ hide }: { hide?: MailboxHideControls }) {
  const t = useMailT();
  const { hideList } = usePageLayout();
  if (hide?.hidden.length) {
    // The list carries the notice when it is out; said twice, it is two
    // sets of the same buttons side by side.
    return hideList ? (
      <div className="flex flex-1 items-center justify-center">
        <HiddenMailboxesNotice hide={hide} />
      </div>
    ) : (
      <div className="flex flex-1 items-center justify-center px-6 text-center">
        <p className="text-sm font-medium text-stone-600">{t("mailboxesHiddenTitle")}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-sm font-medium text-stone-600">{t("noMailboxConnected")}</p>
      <p className="max-w-sm text-sm text-stone-400">{t("noMailboxHint")}</p>
    </div>
  );
}
