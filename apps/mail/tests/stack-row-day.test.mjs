/**
 * A conversation from yesterday, in a stack under Today, says "Yesterday".
 *
 * A row from today or yesterday shows only the clock time, because the day
 * heading says the day. A stack stands under the heading of its newest
 * conversation. An older one in it, from yesterday evening, showed a later
 * clock time than the newest and read as the newer of the two.
 */

import { rowTime, stackRowTime } from "@/lib/mail/date-format";

import { check, suite } from "./harness.mjs";

const t = (key) => ({ bucketYesterday: "Yesterday", bucketToday: "Today" })[key] ?? key;
const at = (daysAgo, hour) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

suite(async () => {
  const today = at(0, 0);
  const lateYesterday = at(1, 23);
  const earlyYesterday = at(1, 8);
  const lastWeek = at(9, 12);

  check(
    "the newest row of a stack under Today shows its time",
    stackRowTime(today, today, t) === rowTime(today)
  );
  check(
    "a row from yesterday in that stack says Yesterday",
    stackRowTime(lateYesterday, today, t) === "Yesterday",
    stackRowTime(lateYesterday, today, t)
  );
  check(
    "in a stack under Yesterday, the rows show their times",
    stackRowTime(earlyYesterday, lateYesterday, t) === rowTime(earlyYesterday)
  );
  check(
    "an older row shows its date, as a row outside a stack does",
    stackRowTime(lastWeek, today, t) === rowTime(lastWeek)
  );
  check(
    "a search result shows the full date",
    stackRowTime(lateYesterday, today, t, { withYear: true }) === rowTime(lateYesterday, { withYear: true })
  );
});
