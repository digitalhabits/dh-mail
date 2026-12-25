/**
 * Did a draft's words already go out (lib/mail/sent-draft.ts)? A thread
 * opened on a reply that had been sent, with the old words in the composer
 * (a tester, 2026-10-05). The net: one of our own messages carrying the
 * draft's words spends the draft. All its words: a corrected mail starts
 * like the one that it corrects. Invented mail only.
 */

import { draftWordsWentOut, wordsOf } from "@/lib/mail/sent-draft";

import { check, suite } from "./harness.mjs";

const draft =
  "<p>Kære begge</p><p><br></p><p>Tak for skemaet! To kommentarer til foråret: kan mellemtimen fra 10-11 sløjfes?</p>";
const sentText =
  "Kære begge\n\nTak for skemaet! To kommentarer til foråret: kan mellemtimen fra 10-11\nsløjfes?\n\nVenlig hilsen\nKim\n\n> On Monday someone wrote:\n> the schedule";

suite(async () => {
  check("words keep letters of any script, lower case", wordsOf("Kære  BEGGE, 10–11!") === "kære begge 10 11");
  check(
    "our sent reply carrying the draft's words spends it",
    draftWordsWentOut(draft, [{ own: true, bodyText: sentText }])
  );
  check(
    "the same words sent as HTML count too",
    draftWordsWentOut(draft, [{ own: true, bodyText: "", bodyHtml: `<div>${draft}<p>Venlig hilsen</p></div>` }])
  );
  check("somebody else's message does not count", !draftWordsWentOut(draft, [{ own: false, bodyText: sentText }]));
  check("a draft does not count as sent", !draftWordsWentOut(draft, [{ own: true, isDraft: true, bodyText: sentText }]));
  check(
    "a reply that says something else leaves the draft",
    !draftWordsWentOut(draft, [{ own: true, bodyText: "Kære begge\n\nJeg vender tilbage i morgen." }])
  );
  check(
    "too few words to tell by decide nothing",
    !draftWordsWentOut("<p>Hi Angela,</p>", [{ own: true, bodyText: "Hi Angela, thanks for lunch!" }])
  );
  const opening =
    "Dear all, the plant sale is on Saturday in the square, and we need four people to carry the tables from the shed. Please meet at the gate at nine, and bring gloves if you have some.";
  const wrong = `${opening} The sale opens at ten. The number for the shed is 41.`;
  check(
    "a corrected mail that starts like the one sent keeps its draft",
    !draftWordsWentOut(`<p>${opening} The sale opens at eleven, not ten as I wrote.</p>`, [{ own: true, bodyText: wrong }])
  );
  check(
    "a much shorter version of a sent mail keeps its draft",
    !draftWordsWentOut(`<p>${opening}</p>`, [{ own: true, bodyText: `${wrong} ${"We also need a cash box and a float. ".repeat(10)}` }])
  );
  check(
    "the quote under a sent reply does not count as more words",
    draftWordsWentOut(`<p>${wrong}</p>`, [
      { own: true, bodyText: `${wrong}\n\nOn Monday Asta wrote:\n${"> We also need a cash box and a float.\n".repeat(12)}` },
    ])
  );
  const files = [{ filename: "map.pdf" }];
  check(
    "a draft with a file that the sent mail lacks is kept",
    !draftWordsWentOut(`<p>${wrong}</p>`, [{ own: true, bodyText: wrong }], files)
  );
  check(
    "with the file on the sent mail too, it is spent",
    draftWordsWentOut(`<p>${wrong}</p>`, [{ own: true, bodyText: wrong, attachments: files }], files)
  );
  check(
    "a numbered list, which only the text part numbers, is read from the HTML",
    draftWordsWentOut("<ol><li>Bring the tables</li><li>Bring the gloves</li></ol>", [
      { own: true, bodyText: "1. Bring the tables\n2. Bring the gloves", bodyHtml: "<ol><li>Bring the tables</li><li>Bring the gloves</li></ol>" },
    ])
  );
  check("no messages, nothing sent", !draftWordsWentOut(draft, []));
});
