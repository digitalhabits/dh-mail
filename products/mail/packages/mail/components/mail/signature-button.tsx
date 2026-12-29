"use client";

/**
 * The signature button, on the row under a message.
 *
 * Its menu is every signature by name, with a tick on the one this message
 * carries, and "No signature". A choice is for this message only. Which one
 * a mailbox starts with, and the signatures themselves, are behind "Edit
 * signatures…" (SignatureDialog.tsx).
 *
 * The mailbox's own default is kept as "no copy", so it follows a change of
 * From. Any other choice is this message's copy, the same as a signature the
 * writer changed by hand (editable-signature.tsx), and every send carries it.
 */

import * as React from "react";
import { Check, Signature } from "lucide-react";

import { MailPopoverContent } from "@/components/mail/MailPopoverContent";
import { fetchSignatureBook, signatureToEditorHtml } from "@/components/mail/SignatureDialog";
import { COMPOSER_TOOLBAR_BUTTON } from "@/components/mail/TextStyleMenu";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useMailT } from "@/lib/mail/i18n";
import { defaultsOf, type SavedSignature, type SignatureBook } from "@/lib/mail/signature-book";
import { cn } from "@/lib/utils";

const ROW = "flex w-full items-center gap-2 rounded-inner px-2 py-1.5 text-left text-sm text-stone-800 hover:bg-[var(--mail-chrome-hover)]";

export function SignatureButton({
  account,
  reply,
  included,
  copy,
  disabled,
  onPick,
  onEditSignatures,
}: {
  /** The sending mailbox. */
  account: string;
  /** A reply or a forward, which a mailbox can sign with another one. */
  reply: boolean;
  /** This message carries a signature. */
  included: boolean;
  /** This message's own copy, or null for the mailbox's default. */
  copy: string | null;
  disabled?: boolean;
  /** `copy` null: the default. `included` false: no signature. */
  onPick: (next: { included: boolean; copy: string | null }) => void;
  onEditSignatures: () => void;
}) {
  const t = useMailT();
  const [open, setOpen] = React.useState(false);
  const [book, setBook] = React.useState<SignatureBook | null>(null);
  // Read each time it opens: another window can have changed them.
  React.useEffect(() => {
    if (!open) return;
    let gone = false;
    void fetchSignatureBook([account])
      .then((next) => {
        if (!gone) setBook(next);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [open, account]);

  const row = book ? defaultsOf(book, account) : null;
  const byDefault = row ? ((reply ? row.reply : row.fresh) ?? row.reply ?? row.fresh) : null;
  const carries = (s: SavedSignature) =>
    included && (copy === null ? s.id === byDefault : signatureToEditorHtml(s.html) === copy);
  const pick = (next: { included: boolean; copy: string | null }) => {
    setOpen(false);
    onPick(next);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={t("signature")}
          aria-label={t("signature")}
          disabled={disabled}
          className={cn(COMPOSER_TOOLBAR_BUTTON, "mail-composer-tool")}
        >
          <Signature className="h-[18px] w-[18px]" aria-hidden />
        </button>
      </PopoverTrigger>
      <MailPopoverContent
        align="start"
        side="top"
        collisionPadding={8}
        className="w-64 rounded-surface p-1"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {book ? (
          <div className="max-h-64 overflow-y-auto">
            {book.signatures.map((s) => (
              <button
                key={s.id}
                type="button"
                role="menuitemradio"
                aria-checked={carries(s)}
                className={ROW}
                onClick={() => pick({ included: true, copy: s.id === byDefault ? null : signatureToEditorHtml(s.html) })}
              >
                <Tick on={carries(s)} />
                <span className="min-w-0 truncate">{s.name}</span>
              </button>
            ))}
            {book.signatures.length ? (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!included}
                className={ROW}
                onClick={() => pick({ included: false, copy: null })}
              >
                <Tick on={!included} />
                {t("noSignature")}
              </button>
            ) : null}
          </div>
        ) : null}
        <div className={cn(book?.signatures.length && "mt-1 border-t border-stone-200 pt-1")}>
          <button
            type="button"
            className={ROW}
            onClick={() => {
              setOpen(false);
              onEditSignatures();
            }}
          >
            <span className="w-4 shrink-0" aria-hidden />
            {t(book && !book.signatures.length ? "newSignatureEllipsis" : "editSignatures")}
          </button>
        </div>
      </MailPopoverContent>
    </Popover>
  );
}

function Tick({ on }: { on: boolean }) {
  return <Check className={cn("h-4 w-4 shrink-0 text-teal-700", !on && "opacity-0")} aria-hidden />;
}
