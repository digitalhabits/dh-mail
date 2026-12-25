"use client";

/**
 * The right-click menu of a row in the Drafts view.
 *
 * The rows had none, so a right-click gave the web view's own menu (Reload),
 * which can do nothing to a draft. Open, a window of its own where the row
 * has one, and Discard, with Undo as everywhere. A right-click on one of
 * several selected rows discards them all, and offers nothing else.
 */

import * as React from "react";
import { flushSync } from "react-dom";
import { ExternalLink, MailOpen, Trash2 } from "lucide-react";

import { MENU_ICON, MENU_ITEM, MenuShell } from "@/components/mail/MenuShell";
import { discardDraftRows } from "@/components/mail/draft-discard-batch";
import {
  draftWindowFor,
  focusDraftRow,
  isThreadDraftRow,
  openDraftAfter,
  openDraftRow,
  type DraftOpeners,
} from "@/components/mail/draft-opening";
import { clearDraftSelection, draftRowKey } from "@/components/mail/draft-selection-store";
import { useMailT } from "@/lib/mail/i18n";
import { rowAfterSelection, selectedInOrder } from "@/lib/mail/multi-select";
import type { MailDraftRow } from "@/lib/mail/types";

/**
 * Discard the selected rows, and open the draft after them. For this menu
 * and for the selection pane, so that both do the same.
 */
export function discardSelectedDrafts(
  rows: MailDraftRow[],
  keys: ReadonlySet<string>,
  open: DraftOpeners,
  refresh: () => void
): void {
  const held = selectedInOrder(rows, new Set(keys), draftRowKey);
  const next = rowAfterSelection(rows, (row: MailDraftRow) => keys.has(draftRowKey(row)));
  clearDraftSelection();
  void discardDraftRows(held, refresh);
  if (next) {
    openDraftRow(next, open, { keepFocus: true });
    focusDraftRow(next.id);
  } else {
    open.closeCompose();
    open.setSelected(null);
  }
}

/**
 * Discard one row. When it is the draft that is open, its composer closes
 * first: a composer saves its draft as it closes, and a save after the
 * delete would bring the draft back. Any other row leaves the open one be.
 */
export function discardOneDraft(
  row: MailDraftRow,
  rows: MailDraftRow[],
  isOpen: boolean,
  open: DraftOpeners,
  refresh: () => void,
  accounts?: readonly string[]
): void {
  if (isOpen) {
    // A reply here and the provider's copy of it share one thread, so the
    // other row is no place to go on to: that composer would stay open.
    const { account, threadId } = row;
    const isGone = (other: MailDraftRow) =>
      draftRowKey(other) === draftRowKey(row) ||
      Boolean(threadId && isThreadDraftRow(other, { account, threadId }));
    flushSync(() => openDraftAfter(rows, isGone, open, accounts));
  }
  void discardDraftRows([row], refresh);
}

type MenuAt = { row: MailDraftRow; x: number; y: number };

export function useDraftRowMenu({
  rows,
  openRow,
  selectedKeys,
  openers,
  refresh,
  accounts,
  onOpen,
  onExpand,
}: {
  rows: MailDraftRow[];
  openRow: MailDraftRow | undefined;
  selectedKeys: ReadonlySet<string>;
  openers: DraftOpeners;
  refresh: () => void;
  accounts: readonly string[];
  onOpen: (row: MailDraftRow) => void;
  onExpand: (row: MailDraftRow) => void;
}): { onMenu: (row: MailDraftRow, event: React.MouseEvent) => void; menu: React.ReactNode } {
  const [at, setAt] = React.useState<MenuAt | null>(null);
  const dismiss = React.useCallback(() => setAt(null), []);
  const onMenu = React.useCallback((row: MailDraftRow, event: React.MouseEvent) => {
    event.preventDefault();
    setAt({ row, x: event.clientX, y: event.clientY });
  }, []);
  if (!at) return { onMenu, menu: null };

  const { row } = at;
  const several = selectedKeys.size > 1 && selectedKeys.has(draftRowKey(row)) ? selectedKeys.size : 0;
  const menu = (
    <DraftRowMenu
      at={at}
      several={several}
      onDismiss={dismiss}
      onOpen={() => onOpen(row)}
      onExpand={draftWindowFor(row) ? () => onExpand(row) : undefined}
      onDiscard={() => {
        if (several) discardSelectedDrafts(rows, selectedKeys, openers, refresh);
        else {
          const isOpen = Boolean(openRow) && draftRowKey(openRow!) === draftRowKey(row);
          discardOneDraft(row, rows, isOpen, openers, refresh, accounts);
        }
      }}
    />
  );
  return { onMenu, menu };
}

function DraftRowMenu({
  at,
  several,
  onDismiss,
  onOpen,
  onExpand,
  onDiscard,
}: {
  at: MenuAt;
  /** How many selected rows it stands for; 0 for the one row. */
  several: number;
  onDismiss: () => void;
  onOpen: () => void;
  onExpand?: () => void;
  onDiscard: () => void;
}) {
  const t = useMailT();
  const firstRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => firstRef.current?.focus(), []);
  const run = (work: () => void) => () => {
    onDismiss();
    work();
  };
  return (
    <MenuShell x={at.x} y={at.y} label={at.row.subject || t("viewDrafts")} onDismiss={onDismiss}>
      {several ? null : (
        <>
          <button ref={firstRef} type="button" role="menuitem" className={MENU_ITEM} onClick={run(onOpen)}>
            <MailOpen className={MENU_ICON} aria-hidden />
            {t("open")}
          </button>
          {onExpand ? (
            <button type="button" role="menuitem" className={MENU_ITEM} onClick={run(onExpand)}>
              <ExternalLink className={MENU_ICON} aria-hidden />
              {t("openInOwnWindow")}
            </button>
          ) : null}
          <div className="my-1 border-t border-stone-200" />
        </>
      )}
      <button
        ref={several ? firstRef : undefined}
        type="button"
        role="menuitem"
        className={MENU_ITEM}
        onClick={run(onDiscard)}
      >
        <Trash2 className={MENU_ICON} aria-hidden />
        {several ? t("discardDraftsCount", { count: several }) : t("discardDraft")}
      </button>
    </MenuShell>
  );
}
