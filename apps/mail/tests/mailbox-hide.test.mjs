/**
 * Hiding a mailbox for a while: by a time, by a weekly schedule, and the
 * rule that a clock never shows a mailbox somebody hid by hand.
 */

import {
  handHideRow,
  hideStep,
  markAfterShow,
  markBeforeStep,
  nextScheduleStart,
  strandedHandHide,
  mailboxHideVerdict,
  readHideState,
  scheduleWindowEnd,
  shownEarlyEnd,
  shownEarlyUntil,
  hideAgainEndsShow,
  hideAgainFor,
  showWordsFor,
  shownEarlyWindow,
} from "@/lib/mail/mailbox-hide";

import { keptFromOnHours } from "@/lib/mail/account-rhythm";
import { check, suite } from "./harness.mjs";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const at = (h, m = 0) => new Date(2026, 9, 5, h, m); // a Monday
const evenings = { hours: [{ start: "18:00", end: "08:00", days: EVERY_DAY }] };

suite(async () => {
  check("no row: not hidden", !mailboxHideVerdict(undefined, at(12)).hidden);

  const timed = { hiddenUntil: at(15).getTime() };
  const v = mailboxHideVerdict(timed, at(14));
  check("hidden until a time", v.hidden && v.reason === "until" && v.untilClock === "15:00", JSON.stringify(v));
  check("and shown after it", !mailboxHideVerdict(timed, at(15, 1)).hidden);

  check("hidden inside a schedule window", mailboxHideVerdict(evenings, at(21)).reason === "schedule");
  check("across midnight too", mailboxHideVerdict(evenings, at(2)).hidden);
  check("and not outside it", !mailboxHideVerdict(evenings, at(12)).hidden);
  check("it says when the window ends", mailboxHideVerdict(evenings, at(21)).untilClock === "08:00");

  const end = scheduleWindowEnd(evenings.hours, at(21));
  check("the window's end, as a moment", end === new Date(2026, 9, 6, 8, 0).getTime(), new Date(end ?? 0).toString());
  check("no window, no end", scheduleWindowEnd(evenings.hours, at(12)) === null);
  const shownEarly = { ...evenings, shownUntil: end };
  check("shown early inside a window stays shown till it ends", !mailboxHideVerdict(shownEarly, at(23)).hidden);
  check("and the next window hides it again", mailboxHideVerdict(shownEarly, new Date(2026, 9, 6, 19)).hidden);

  // During the 15 minutes (mockup 10a): until when, and hidden again after.
  const fifteen = { ...evenings, shownUntil: at(21, 15).getTime() };
  const early = shownEarlyWindow(fifteen, at(21));
  check("shown early has a window", early?.endsAt.getTime() === at(21, 15).getTime());
  check("and the schedule hides it after", early?.then.hidden === true && early.then.reason === "schedule");
  check("no window once it ran out", shownEarlyWindow(fifteen, at(21, 20)) === null);
  check("no window outside the schedule's hours", shownEarlyWindow({ ...evenings, shownUntil: at(12, 15).getTime() }, at(12)) === null);
  // Shown early, the menu offers the schedule back, until the window ends.
  check("shown early says when its window ends", shownEarlyUntil(shownEarly, at(23)) === "08:00", shownEarlyUntil(shownEarly, at(23)));
  check("not outside a window", shownEarlyUntil(shownEarly, new Date(2026, 9, 6, 12)) === null);
  check("not when it was never shown early", shownEarlyUntil(evenings, at(23)) === null);
  const { shownUntil: _dropped, ...resumed } = shownEarly;
  check("the schedule back: hidden again at once", hideStep(resumed, true, at(23)) === "hide");

  // What the page does to the "in Mail" flag.
  check("a time hides a shown mailbox", hideStep(timed, true, at(14)) === "hide");
  check("its end shows it, when this machine hid it", hideStep({ ...timed, autoHidden: true }, false, at(16)) === "show");
  check("but never one hidden by hand", hideStep(timed, false, at(16)) === null);
  check("nor one with no row at all", hideStep(undefined, false, at(16)) === null);
  check("nothing to do while it agrees", hideStep({ ...timed, autoHidden: true }, false, at(14)) === null);

  const read = readHideState({
    accounts: { "Alma@Example.org": { hiddenUntil: 5, autoHidden: true, hours: [{ start: "18:00", end: "08:00", days: [1] }, { start: "x" }] }, bad: "y" },
    showWords: 7,
  });
  check("stored state is read by lower-case address", Boolean(read.accounts["alma@example.org"]));
  check("with only the well-formed windows", read.accounts["alma@example.org"].hours.length === 1);
  check("and the friction count", read.showWords === 7);
  check("rubbish is no state", Object.keys(readHideState("nope").accounts).length === 0);

  // Hide again after: an early show is cut short.
  const noon = at(12);
  const in10 = noon.getTime() + 10 * 60_000;
  check("with Never, shown early lasts until its own end", shownEarlyEnd(at(14).getTime(), 0, noon) === at(14).getTime());
  check("with 10 minutes, it hides again after 10", shownEarlyEnd(at(14).getTime(), 10, noon) === in10);
  check("its own end comes first when sooner", shownEarlyEnd(at(12, 5).getTime(), 10, noon) === at(12, 5).getTime());
  check("Never and no end of its own: nothing hides it", shownEarlyEnd(null, 0, noon) === null);
  const untilTwo = { hiddenUntil: at(14).getTime(), shownUntil: in10 };
  check("hidden until 14:00, shown early: not hidden now", !mailboxHideVerdict(untilTwo, at(12, 5)).hidden);
  check("and hidden again once the 10 minutes are up", mailboxHideVerdict(untilTwo, at(12, 11)).hidden);
  check("so the clock hides it again", hideStep(untilTwo, true, at(12, 11)) === "hide");
  const cut = { ...evenings, shownUntil: at(20, 10).getTime() };
  check("shown early in a window, hidden again when the cut runs out", mailboxHideVerdict(cut, at(20, 11)).hidden);
  check("the setting is read when it is one of the menu's", readHideState({ accounts: {}, hideAgainMinutes: 30 }).hideAgainMinutes === 30);
  check("and dropped when it is not", readHideState({ accounts: {}, hideAgainMinutes: 7 }).hideAgainMinutes === undefined);

  // Not set, an early show lasts 15 minutes (2026-11-07). Never is a choice, kept as 0.
  check("not set: hidden again after 15 minutes", hideAgainFor(readHideState({ accounts: {} }), "a@x.example") === 15);
  check("Never is kept, not read as not set", readHideState({ accounts: {}, hideAgainMinutes: 0 }).hideAgainMinutes === 0);
  check("so Never stays Never", hideAgainFor(readHideState({ accounts: {}, hideAgainMinutes: 0 }), "a@x.example") === 0);
  check("an account's own Never wins over the default",
    hideAgainFor(readHideState({ accounts: { "a@x.example": { hideAgainMinutes: 0 } } }), "a@x.example") === 0);

  // The question before an early show names how long, when the cut ends it.
  const t0 = new Date(2026, 9, 17, 9, 0);
  const inMinutes = (m) => t0.getTime() + m * 60_000;
  check("15 minutes, with the schedule ending in 2 hours: the cut ends it", hideAgainEndsShow(inMinutes(120), 15, t0));
  check("15 minutes, with the schedule ending in 10: the schedule ends it", !hideAgainEndsShow(inMinutes(10), 15, t0));
  check("15 minutes, with no end of its own: the cut ends it", hideAgainEndsShow(null, 15, t0));
  check("Never: nothing to name", !hideAgainEndsShow(inMinutes(120), 0, t0));

  // Shown weekdays 07:00 – 18:00, kept as the hours hidden: a night is two
  // windows, "18:00 – 00:00" and "00:00 – 07:00" the day after.
  const workHidden = keptFromOnHours([{ start: "07:00", end: "18:00", days: [0, 1, 2, 3, 4] }]);
  const tuesdayNight = new Date(2026, 9, 6, 23, 0); // 6 Oct 2026 is a Tuesday
  const night = mailboxHideVerdict({ hours: workHidden }, tuesdayNight);
  check("hidden on Tuesday night", night.hidden && night.reason === "schedule");
  check("shown again at 07:00, not at midnight", night.untilClock === "07:00", night.untilClock);
  check("on Wednesday morning", night.endsAt?.getDate() === 7 && night.endsAt?.getHours() === 7, String(night.endsAt));
  const friday = mailboxHideVerdict({ hours: workHidden }, new Date(2026, 9, 9, 19, 0));
  check("on Friday evening, shown again on Monday at 07:00", friday.endsAt?.getDate() === 12 && friday.untilClock === "07:00", String(friday.endsAt));
  check("so showing it now lasts until then", scheduleWindowEnd(workHidden, tuesdayNight) === night.endsAt.getTime());

  // Each account can have its own words and "Hide again after".
  const own = readHideState({ showWords: 20, hideAgainMinutes: 15, accounts: { "a@x.example": { showWords: 0 }, "b@x.example": { hideAgainMinutes: 60 } } });
  check("an account's own words are kept, 0 too", own.accounts["a@x.example"].showWords === 0);
  check("its words are its own", showWordsFor(own, "a@x.example") === 0);
  check("another's are every account's", showWordsFor(own, "b@x.example") === 20 && showWordsFor(own, "c@x.example") === 20);
  check("and its own Hide again after", hideAgainFor(own, "b@x.example") === 60 && hideAgainFor(own, "a@x.example") === 15);

  /*
    Hidden by hand, a mailbox with a schedule is the schedule's again at the
    schedule's next change (2026-11-05). `evenings` hides it 18:00 – 08:00.
  */
  check("the next window starts at 18:00 today", nextScheduleStart(evenings.hours, at(12)) === at(18).getTime());
  check("no schedule, no next window", nextScheduleStart(undefined, at(12)) === null);

  const handNoon = handHideRow(evenings, at(12));
  check("hidden by hand at noon: by hand until 18:00", handNoon.byHandUntil === at(18).getTime() && handNoon.autoHidden === true, JSON.stringify(handNoon));
  const noonVerdict = mailboxHideVerdict(handNoon, at(13));
  check("so at 13:00 it is hidden by hand, until 18:00", noonVerdict.hidden && noonVerdict.reason === "hand" && noonVerdict.untilClock === "18:00");
  const evening = mailboxHideVerdict(handNoon, at(20));
  check("at 20:00 the schedule hides it", evening.hidden && evening.reason === "schedule");
  const nextDay = new Date(2026, 9, 6, 9);
  check("and at 09:00 the next day it is shown", !mailboxHideVerdict(handNoon, nextDay).hidden && hideStep(handNoon, false, nextDay) === "show");

  const handNight = handHideRow({ ...evenings, shownUntil: at(23).getTime() }, at(21));
  check("shown early at night, hidden by hand again: the window hides it", handNight.autoHidden === true && !handNight.byHandUntil && !handNight.shownUntil);
  check("and it is shown when the window ends", hideStep(handNight, false, nextDay) === "show");

  const handNoSchedule = handHideRow({ hiddenUntil: at(15).getTime() }, at(12));
  check("no schedule: hidden until shown, as before", !handNoSchedule.autoHidden && !handNoSchedule.byHandUntil && !handNoSchedule.hiddenUntil);
  check("which no clock shows", hideStep(handNoSchedule, false, nextDay) === null);

  const stuck = strandedHandHide(evenings, false, at(12));
  check("a mailbox stuck from before is taken over: by hand until 18:00", stuck?.byHandUntil === at(18).getTime() && stuck?.autoHidden === true);
  const stuckNight = strandedHandHide(evenings, false, at(22));
  check("in a window, the window takes it over", stuckNight?.autoHidden === true && !stuckNight?.byHandUntil);
  check("a shown mailbox is left alone", strandedHandHide(evenings, true, at(12)) === null);
  check("as is one with no schedule", strandedHandHide({}, false, at(12)) === null);
  check("and one the clock hid already", strandedHandHide({ ...evenings, autoHidden: true }, false, at(12)) === null);
  check("byHandUntil is read back from storage",
    readHideState({ accounts: { "a@x.example": { ...evenings, byHandUntil: 5, autoHidden: true } } }).accounts["a@x.example"].byHandUntil === 5);

  // Hidden by hand at 07:00, half an hour before the schedule's window
  // (07:30 to 15:00). At 15:00 the mailbox shows again.
  {
    const hours = [{ start: "07:30", end: "15:00", days: [0, 1, 2, 3, 4] }];
    const byHand = handHideRow({ hours }, at(7));
    check("by hand before a window: until the window begins", byHand.byHandUntil === at(7, 30).getTime() && byHand.autoHidden === true);
    check("in the window, the schedule hides it", mailboxHideVerdict(byHand, at(12)).reason === "schedule");
    check("nothing to do in the window", hideStep(byHand, false, at(12)) === null && strandedHandHide(byHand, false, at(12)) === null);
    check("at the window's end the clock shows it", hideStep(byHand, false, at(15, 1)) === "show");

    // The show is refused (no network after the computer wakes). The mark
    // stays, so the next look of the clock tries again.
    const refused = markBeforeStep(byHand, "show");
    check("a show that is not saved yet keeps the mark", refused.autoHidden === true);
    check("so the clock tries again", hideStep(refused, false, at(15, 2)) === "show");
    check("and it is not taken as hidden by hand", strandedHandHide(refused, false, at(15, 2)) === null);
    // Saved: the mark goes, and nothing more is done.
    const shown = markAfterShow(refused);
    check("a saved show takes the mark away", shown.autoHidden === undefined && hideStep(shown, true, at(15, 3)) === null);
    check("a hide sets the mark first", markBeforeStep({ hours }, "hide").autoHidden === true);
  }

  // Across a DST spring-forward night (2026-03-28 23:00 -> 2026-03-29 07:30 in Europe),
  // schedule end still lands on the wall-clock hour and minute.
  {
    const dstNight = keptFromOnHours([{ start: "07:30", end: "18:00", days: EVERY_DAY }]);
    const beforeDst = new Date(2026, 2, 28, 23, 0);
    const verdict = mailboxHideVerdict({ hours: dstNight }, beforeDst);
    check(
      "schedule end keeps wall-clock 07:30 across spring-forward night",
      verdict.hidden &&
        verdict.endsAt != null &&
        verdict.endsAt.getDate() === 29 &&
        verdict.endsAt.getHours() === 7 &&
        verdict.endsAt.getMinutes() === 30,
      String(verdict.endsAt)
    );
  }
});
