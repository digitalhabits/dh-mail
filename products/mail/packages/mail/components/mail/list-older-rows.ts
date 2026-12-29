/**
 * What Load more brought, kept over a refresh.
 *
 * A refresh reads the first page of each mailbox and puts it in the list.
 * It runs once a minute and after each change of the copy, and it took away
 * every older row the reader had loaded, with the place they were reading
 * (2026-12-29). So the rows older than the new first page stay, and the next
 * Load more goes on from where the last one stopped.
 *
 * A row kept this way is as it was when it was loaded. Sync, and coming back
 * to the view, read the list from its first page again.
 */

import type { MailThreadSummary } from "@/lib/mail/types";

/** How many pages one Load more reads at most, looking for a row to show. */
export const LOAD_MORE_PAGES = 10;

/** The view that Load more was pressed in, and the cursor after its last page. */
export type LoadedOlder = { key: string; cursor: string | null };

const rowKey = (t: MailThreadSummary) => `${t.account.toLowerCase()}|${t.threadId}`;
const timeOf = (t: MailThreadSummary) => Date.parse(t.lastAt ?? "") || 0;

/**
 * The new first page with the older rows after it. For one mailbox: rows of
 * another one in `before` are left out. `more` says that the page does not
 * end the mailbox. If it does, there is nothing older to keep.
 */
export function withOlderRows(
  older: LoadedOlder | null,
  page: MailThreadSummary[],
  before: readonly MailThreadSummary[],
  more: boolean
): MailThreadSummary[] {
  if (!older || !more || !page.length) return page;
  const account = page[0].account.toLowerCase();
  const inPage = new Set(page.map(rowKey));
  const end = Math.min(...page.map(timeOf));
  return [
    ...page,
    ...before.filter((t) => t.account.toLowerCase() === account && timeOf(t) < end && !inPage.has(rowKey(t))),
  ];
}

/**
 * Where the next Load more goes on: from where the last one stopped, not
 * right behind the new first page. No more at all is no more.
 */
export function cursorAfterRefresh(older: LoadedOlder | null, fresh: string | null): string | null {
  return older && fresh ? older.cursor : fresh;
}

/** The request for one read of the list. */
export function fillListRequestParams(
  params: URLSearchParams,
  snoozedView: boolean,
  debouncedSearch: string,
  fresh: boolean,
  incremental: boolean,
  appendListParams: (p: URLSearchParams) => void
): void {
  if (snoozedView) {
    if (debouncedSearch) params.set("q", debouncedSearch);
    return;
  }
  appendListParams(params);
  if (fresh) params.set("fresh", "1");
  if (incremental) params.set("incremental", "1");
}
