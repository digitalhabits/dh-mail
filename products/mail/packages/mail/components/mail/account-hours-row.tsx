"use client";

/**
 * An account's hours in Settings, under Accounts: when it is shown, when
 * new mail comes in, and the way to change both.
 *
 * "change hours" opens the menu that the account's tab has
 * (account-hours-menu.tsx), so there is one place that knows the rules, and
 * the words to type are asked for here too.
 */

import * as React from "react";

import { AccountHoursMenu, type PauseControls } from "@/components/mail/account-hours-menu";
import { useHoursLine } from "@/components/mail/hidden-status";
import type { MailboxHideControls } from "@/components/mail/use-mailbox-hide";
import type { AccountChipLabel } from "@/lib/mail/account-labels";
import { useMailT } from "@/lib/mail/i18n";
import { quietHoursForAccount } from "@/lib/mail/quiet-hours";

/** What the page knows of hiding and pausing, for the menu. */
export type AccountHoursControls = {
  labels: Map<string, AccountChipLabel>;
  isOutlookAccount: (email: string) => boolean;
  hide: MailboxHideControls;
  pause: PauseControls;
};

export function AccountHoursRow({
  account,
  accounts,
  controls,
}: {
  account: string;
  /** Every account, the hidden ones too. */
  accounts: string[];
  controls: AccountHoursControls;
}) {
  const t = useMailT();
  const line = useHoursLine();
  const [menu, setMenu] = React.useState<{ x: number; y: number } | null>(null);
  const { hide, pause } = controls;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 border-t border-dashed border-stone-200 px-3 py-1.5 text-xs text-stone-700">
      <span>{t("hoursShownLine", { hours: line(hide.hoursOf(account)) })}</span>
      <span>{t("hoursNewMailLine", { hours: line(quietHoursForAccount(pause.state, account)) })}</span>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        // Each account has its own: say whose.
        aria-label={`${t("changeHours")}: ${account}`}
        className="font-medium text-teal-700 hover:underline"
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setMenu({ x: box.left, y: box.bottom + 6 });
        }}
      >
        {t("changeHours")}
      </button>
      {menu ? (
        <AccountHoursMenu
          account={account}
          accounts={accounts}
          labels={controls.labels}
          isOutlookAccount={controls.isOutlookAccount}
          x={menu.x}
          y={menu.y}
          hide={hide}
          pause={pause}
          onDismiss={() => setMenu(null)}
        />
      ) : null}
    </div>
  );
}
