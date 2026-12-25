import * as React from "react";

import type { MailRecipient } from "@/lib/mail/contact-list-types";
import { useMailT } from "@/lib/mail/i18n";
import { recipientsSorted } from "@/lib/mail/recipient-chips";

/**
 * "Sort A–Z", beside the box to type in, while a long list is unfolded.
 *
 * Only on a press: the order is the writer's, and somebody added goes at the
 * end, where they are seen. Gone when there is nothing to sort, which also
 * says that the press worked.
 */
export function RecipientSortButton({
  values,
  onSort,
}: {
  values: MailRecipient[];
  onSort: (next: MailRecipient[]) => void;
}) {
  const t = useMailT();
  const sorted = React.useMemo(() => recipientsSorted(values), [values]);
  if (sorted === values) return null;
  return (
    <button
      type="button"
      className="shrink-0 rounded-full px-1.5 py-0.5 text-[13px] font-medium text-teal-700 hover:underline"
      // The focus stays in the box: if it left, the list would fold.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onSort(sorted)}
    >
      {t("sortRecipients")}
    </button>
  );
}
