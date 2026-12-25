"use client";

import * as React from "react";
import { Check, Loader2, Mail } from "lucide-react";
import { toast } from "@/lib/mail/toast";

import {
  SettingsDialog,
  SettingsGroup,
  SettingsHeading,
  SettingsRow,
  SettingsToggle,
  settingsPrimaryButton,
  settingsSecondaryButton,
} from "@/components/mail/settings-ui";
import { AccountMark } from "@/components/mail/AccountMark";
import { AutoReplyAssist } from "@/components/mail/team-layer";
import { ComposerToolbar } from "@/components/mail/ComposerToolbar";
import { DateField } from "@/components/ui/calendar";
import { formatDateKey } from "@/components/ui/calendar-dates";
import { accountChipLabels } from "@/lib/mail/account-labels";
import { useAccountMarks } from "@/lib/mail/account-mark";
import { readAccountOrder, sortAccountsByOrder } from "@/lib/mail/account-order";
import { useAccountOrder } from "@/lib/mail/use-account-order";
import {
  RichTextEditor,
  type RichTextEditorHandle,
} from "@/components/ui/RichTextEditor";
import { useMailT } from "@/lib/mail/i18n";
import { cn } from "@/lib/utils";
import { mailHasTeamAssist } from "@/lib/mail/product-flavor";
import { mailApiFetch } from "@/lib/mail/api";
import { onAutoReplyChanged } from "@/lib/mail/autoreply-changed";
import type { MailProvider } from "@/lib/mail/types";
import { AUTO_REPLY_LEFT_OUT_KEY } from "@/lib/mail/storage-keys";


/** Mirror of the server's MailAutoReply (lib/mail/inbox.ts). */
export type AutoReplyDto = {
  account: string;
  provider: MailProvider;
  /** False when the reply cannot carry a subject of its own. */
  subjectSupported: boolean;
  enabled: boolean;
  subject: string;
  bodyHtml: string;
  restrictToContacts: boolean;
  startTime: number | null;
  endTime: number | null;
  needsReconnect: boolean;
  /** Set when this mailbox has no auto-reply to manage — say so, don't offer. */
  unavailable?: string;
};

/**
 * The "All" tab: one reply for every mailbox. Editing it sets
 * the same reply on each; a mailbox's own tab can still override it.
 */
const ALL = "__all__";

/** The mailboxes the All tab leaves out, as the reader last chose. */
function readLeftOut(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(AUTO_REPLY_LEFT_OUT_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((e): e is string => typeof e === "string").map((e) => e.toLowerCase())
      : [];
  } catch {
    return [];
  }
}

function writeLeftOut(leftOut: string[]): void {
  try {
    localStorage.setItem(AUTO_REPLY_LEFT_OUT_KEY, JSON.stringify(leftOut));
  } catch {
    /* private mode */
  }
}

/** Whether two mailboxes' replies say and do the same thing. */
function sameReply(a: FormState, b: FormState, withSubject: boolean): boolean {
  return (
    a.enabled === b.enabled &&
    a.firstDay === b.firstDay &&
    a.lastDay === b.lastDay &&
    a.bodyHtml === b.bodyHtml &&
    a.restrictToContacts === b.restrictToContacts &&
    (!withSubject || a.subject === b.subject)
  );
}

/** True when this auto-reply is currently sending (on, and not past its last day). */
export function autoReplyActive(a: AutoReplyDto, now = Date.now()): boolean {
  return a.enabled && (a.endTime === null || a.endTime > now);
}

type FormState = {
  enabled: boolean;
  firstDay: string; // yyyy-mm-dd, "" = unset
  lastDay: string; // "" = no end date
  subject: string;
  bodyHtml: string;
  restrictToContacts: boolean;
};

/** Sets one of the two dates to today. */
function TodayButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  const t = useMailT();
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="rounded px-1 text-[11px] font-medium text-stone-500 hover:text-stone-900 hover:underline"
    >
      {t("today")}
    </button>
  );
}

function msToDateInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

/** Local midnight at the start of the given yyyy-mm-dd. */
function dateInputToMs(value: string, extraDays = 0): number {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d + extraDays).getTime();
}

function toFormState(a: AutoReplyDto): FormState {
  return {
    enabled: a.enabled,
    firstDay: a.startTime !== null ? msToDateInput(a.startTime) : "",
    // Gmail's endTime is the midnight *after* the last day (exclusive).
    lastDay: a.endTime !== null ? msToDateInput(a.endTime - 1) : "",
    subject: a.subject,
    bodyHtml: a.bodyHtml,
    restrictToContacts: a.restrictToContacts,
  };
}

/** Whether a form says exactly what the mailbox holds. */
function sameForm(a: FormState, b: FormState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The same small capitals every other settings surface uses.
 *
 * Its own spacing rather than the shared margins: these headings sit inside a
 * dialog whose sections are already spaced apart, not stacked straight onto
 * one another the way a settings panel's are.
 */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return <SettingsHeading className="mb-0 mt-0">{children}</SettingsHeading>;
}

/** What the auto-reply dialog takes. */
export type AutoReplyDialogProps = {
  open: boolean;
  /** Back to the Settings page that opened the dialog, when one did. */
  onBack?: () => void;
  /** Account tab to open on (from the accounts menu links). */
  initialAccount?: string | null;
  onClose: () => void;
  /** Fired with the fresh server state after a successful save. */
  onSaved: (updated: AutoReplyDto) => void;
};

export function AutoReplyDialog({
  open,
  initialAccount,
  onClose,
  onBack,
  onSaved,
}: AutoReplyDialogProps) {
  const { active, chosen, dirty, editable, editorHandle, forms, items, loadError, loadStamp, marks, repliesDiffer, saveAll, saveStatus, setActive, setLoadStamp, showAll, t, tabLabels, tabs, toggleUseFor, updateForm } = useAutoReplyDialogState({ initialAccount, onSaved, open });
  /*
    Leaving with changes not saved asks first. Escape, the cross, the
    backdrop, Back and Cancel all come here.
  */
  const [confirmLeave, setConfirmLeave] = React.useState<null | (() => void)>(null);
  React.useEffect(() => {
    if (!open) setConfirmLeave(null);
  }, [open]);

  if (!open) return null;

  const activeItem = items?.find((a) => a.account === active) ?? null;
  const form = active ? forms[active] : undefined;
  const onAll = active === ALL;
  const leave = (go: () => void) => {
    // The question is open: its own Escape answers it, not this one.
    if (confirmLeave) return;
    if (dirty.length > 0 && saveStatus !== "saving") setConfirmLeave(() => go);
    else go();
  };
  const showFooter = active && (onAll || (activeItem && !activeItem.needsReconnect && !activeItem.unavailable));

  return (
    <>
    <SettingsDialog
      title={t("autoReplyTitle")}
      width="w-[640px]"
      onClose={() => leave(onClose)}
      onBack={onBack ? () => leave(onBack) : undefined}
      nav={
        tabs.length > 1 ? (
          /*
            The same tabs the mail list wears: a track, a pill for the one
            chosen, each mailbox by its picture and its short name. Four
            addresses written out in full ran off the end of the dialog and
            read as nothing the reader had seen before — and whose mailbox
            this is is the same question here as it is over the list, so it
            should be asked in the same shape. The row scrolls sideways for
            a fifth mailbox rather than squeezing them all.
          */
          <div className="-mx-0.5 overflow-x-auto px-0.5 pb-1 [scrollbar-width:thin]">
            <div className="flex w-max items-center gap-1 rounded-full bg-[var(--mail-segment-track)] p-1">
              {showAll ? (
                <button
                  type="button"
                  title={t("allMailboxes")}
                  aria-pressed={onAll}
                  onClick={() => setActive(ALL)}
                  className={cn(
                    "flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] transition-colors",
                    onAll
                      ? "bg-[var(--mail-segment-active)] font-semibold text-[var(--mail-segment-active-fg)] shadow-sm"
                      : "text-[var(--mail-segment-fg)] hover:text-[var(--mail-segment-active-fg)]"
                  )}
                >
                  <Mail className="h-3.5 w-3.5" aria-hidden />
                  {t("tabAll")}
                </button>
              ) : null}
              {tabs.map((a) => {
                const label = tabLabels.get(a.account);
                const chosen = active === a.account;
                return (
                  <button
                    key={a.account}
                    type="button"
                    title={a.account}
                    aria-pressed={chosen}
                    onClick={() => setActive(a.account)}
                    className={cn(
                      "flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] transition-colors",
                      chosen
                        ? "bg-[var(--mail-segment-active)] font-semibold text-[var(--mail-segment-active-fg)] shadow-sm"
                        : "text-[var(--mail-segment-fg)] hover:text-[var(--mail-segment-active-fg)]"
                    )}
                  >
                    <AccountMark
                      mark={marks[a.account.trim().toLowerCase()]}
                      provider={a.provider}
                    />
                    <span className="max-w-[10rem] truncate">
                      {label?.primary ?? a.account}
                    </span>
                    {label?.suffix ? (
                      <span className="text-stone-400">· {label.suffix}</span>
                    ) : null}
                    {autoReplyActive(a) ? (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                        title={t("autoReplyOn")}
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null
      }
      footer={
        showFooter ? (
          <>
            {saveStatus === "held" ? (
              <span className="mr-auto text-xs text-amber-600">{t("writeAutoReplyFirst")}</span>
            ) : saveStatus === "error" ? (
              <span className="mr-auto text-xs text-red-600">{t("couldNotSaveAutoReply")}</span>
            ) : onAll && chosen.length < editable.length ? (
              <span className="mr-auto text-xs text-muted-foreground">
                {t("autoReplySavesTo", {
                  names: chosen.map((a) => tabLabels.get(a.account)?.primary ?? a.account).join(", "),
                })}
              </span>
            ) : null}
            <button type="button" className={settingsSecondaryButton} onClick={() => leave(onClose)}>
              {t("cancel")}
            </button>
            <button
              type="button"
              className={settingsPrimaryButton}
              disabled={dirty.length === 0 || saveStatus === "saving"}
              onClick={() =>
                void saveAll().then((ok) => {
                  if (ok) onClose();
                })
              }
            >
              {saveStatus === "saving" ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("saving")}
                </span>
              ) : (
                t("save")
              )}
            </button>
          </>
        ) : null
      }
    >
        <AutoReplyBody active={active} activeItem={activeItem} chosen={chosen} editable={editable} marks={marks} tabLabels={tabLabels} toggleUseFor={toggleUseFor} editorHandle={editorHandle} form={form} forms={forms} items={items} loadError={loadError} loadStamp={loadStamp} onAll={onAll} repliesDiffer={repliesDiffer} setLoadStamp={setLoadStamp} t={t} updateForm={updateForm} />
    </SettingsDialog>
    {confirmLeave ? (
      <SettingsDialog
        title={t("autoReplyDiscardAsk")}
        width="w-[400px]"
        bare
        onClose={() => setConfirmLeave(null)}
        footer={
          <>
            <button type="button" className={settingsSecondaryButton} onClick={() => setConfirmLeave(null)}>
              {t("keepEditing")}
            </button>
            <button
              type="button"
              autoFocus
              className="rounded-control bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              onClick={() => {
                const go = confirmLeave;
                setConfirmLeave(null);
                go();
              }}
            >
              {t("discardChanges")}
            </button>
          </>
        }
      >
        <p className="text-sm text-stone-600">{t("autoReplyDiscardBody")}</p>
      </SettingsDialog>
    ) : null}
    </>
  );
}

/** The dialog's body: the reply of the mailbox chosen, or of all of them. */
function AutoReplyBody({
  active,
  activeItem,
  chosen,
  editable,
  marks,
  tabLabels,
  toggleUseFor,
  editorHandle,
  form,
  forms,
  items,
  loadError,
  loadStamp,
  onAll,
  repliesDiffer,
  setLoadStamp,
  t,
  updateForm,
}: {
  active: ReturnType<typeof useAutoReplyDialogState>["active"];
  activeItem: AutoReplyDto | null;
  chosen: ReturnType<typeof useAutoReplyDialogState>["chosen"];
  editable: ReturnType<typeof useAutoReplyDialogState>["editable"];
  marks: ReturnType<typeof useAutoReplyDialogState>["marks"];
  tabLabels: ReturnType<typeof useAutoReplyDialogState>["tabLabels"];
  toggleUseFor: ReturnType<typeof useAutoReplyDialogState>["toggleUseFor"];
  editorHandle: ReturnType<typeof useAutoReplyDialogState>["editorHandle"];
  form: FormState | undefined;
  forms: ReturnType<typeof useAutoReplyDialogState>["forms"];
  items: ReturnType<typeof useAutoReplyDialogState>["items"];
  loadError: ReturnType<typeof useAutoReplyDialogState>["loadError"];
  loadStamp: ReturnType<typeof useAutoReplyDialogState>["loadStamp"];
  onAll: boolean;
  repliesDiffer: ReturnType<typeof useAutoReplyDialogState>["repliesDiffer"];
  setLoadStamp: ReturnType<typeof useAutoReplyDialogState>["setLoadStamp"];
  t: ReturnType<typeof useAutoReplyDialogState>["t"];
  updateForm: ReturnType<typeof useAutoReplyDialogState>["updateForm"];
}) {
  return (
    <>{items === null ? (
          <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
            {loadError ?? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("loadingSettings")}
              </>
            )}
          </div>
        ) : (
          <>
            {activeItem?.unavailable ? (
              <div className="py-8 text-sm text-muted-foreground">
                {activeItem.unavailable}
              </div>
            ) : activeItem?.needsReconnect ? (
              <div className="py-8 text-sm text-muted-foreground">
                {t("autoReplyNeedsReconnectBefore")}
                <strong>{activeItem.account}</strong>
                {t("autoReplyNeedsReconnectAfter")}
              </div>
            ) : form && active ? (
              <div className="space-y-4">
                {onAll ? (
                  /*
                    Which mailboxes the All tab sets. Work only, say: untick
                    the rest. The choice is kept, so it stays set for the
                    next time away. Each mailbox's own tab still sets that
                    mailbox alone.
                  */
                  <div className="space-y-2">
                    <SectionLabel>{t("autoReplyUseFor")}</SectionLabel>
                    <div className="flex flex-wrap gap-1.5" title={t("autoReplyUseForHint")}>
                      {editable.map((a) => {
                        const on = chosen.some((c) => c.account === a.account);
                        const last = on && chosen.length === 1;
                        const label = tabLabels.get(a.account);
                        return (
                          <button
                            key={a.account}
                            type="button"
                            aria-pressed={on}
                            aria-label={a.account}
                            title={last ? t("autoReplyKeepOne") : a.account}
                            onClick={() => toggleUseFor(a.account)}
                            className={cn(
                              "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[13px] transition-colors",
                              on
                                ? "border-teal-700/30 bg-teal-50 text-teal-900"
                                : "border-stone-200 text-stone-500 hover:border-stone-300 hover:text-stone-800",
                              last && "cursor-default"
                            )}
                          >
                            {on ? (
                              <Check className="h-3.5 w-3.5" aria-hidden />
                            ) : (
                              <AccountMark mark={marks[a.account.trim().toLowerCase()]} provider={a.provider} />
                            )}
                            <span className="max-w-[10rem] truncate" aria-hidden>
                              {label?.primary ?? a.account}
                            </span>
                            {label?.suffix ? (
                              <span className="text-stone-400" aria-hidden>· {label.suffix}</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
                {onAll && repliesDiffer ? (
                  <p className="rounded-control bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
                    {t("autoRepliesDiffer", { count: chosen.length })}
                  </p>
                ) : null}
                <SettingsGroup>
                  <SettingsRow
                    label={
                      !onAll
                        ? t("autoReply")
                        : chosen.length === editable.length
                          ? t("autoReplyAllAccounts")
                          : chosen.length === 1
                            ? t("autoReplyOneAccount", { name: chosen[0].account })
                            : t("autoReplySomeAccounts", { count: chosen.length })
                    }
                    control={
                      <SettingsToggle
                        checked={form.enabled}
                        onChange={(next) =>
                          updateForm(active, { enabled: next })
                        }
                        label={t("autoReply")}
                      />
                    }
                  />
                </SettingsGroup>

                <div className="space-y-2">
                  <SectionLabel>{t("when")}</SectionLabel>
                  <div className="flex items-start gap-3">
                    <div className="flex flex-col items-start gap-1">
                      <DateField
                        // The name replaces the date the button shows, so
                        // the date goes in the name too.
                        ariaLabel={
                          form.firstDay
                            ? `${t("firstDay")}: ${formatDateKey(form.firstDay)}`
                            : t("firstDay")
                        }
                        value={form.firstDay}
                        onChange={(key) =>
                          updateForm(active, { firstDay: key })
                        }
                      />
                      <TodayButton
                        label={t("firstDayToday")}
                        onClick={() =>
                          updateForm(active, { firstDay: msToDateInput(Date.now()) })
                        }
                      />
                    </div>
                    <span className="py-1.5 text-stone-400">→</span>
                    <div className="flex flex-col items-start gap-1">
                      <DateField
                        ariaLabel={`${t("lastDayOptional")}: ${
                          form.lastDay ? formatDateKey(form.lastDay) : t("noEndDate")
                        }`}
                        placeholder={t("noEndDate")}
                        value={form.lastDay}
                        // The calendar cannot offer a day before the first one.
                        min={form.firstDay || undefined}
                        clearable
                        onChange={(key) => updateForm(active, { lastDay: key })}
                      />
                      <TodayButton
                        label={t("lastDayToday")}
                        onClick={() =>
                          updateForm(active, { lastDay: msToDateInput(Date.now()) })
                        }
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <SectionLabel>{t("message")}</SectionLabel>
                    {/* Only the menu that writes the message is a part a
                        build can add. Setting the out-of-office is a plain
                        provider setting, so the rest of this dialog is not
                        gated. The public app draws no menu here. */}
                    {mailHasTeamAssist() ? (
                      <AutoReplyAssist
                        account={active}
                        form={forms[active]}
                        onDrafted={(draft) => {
                          updateForm(active, draft);
                          setLoadStamp((n) => n + 1);
                        }}
                      />
                    ) : null}
                  </div>

                  {/* No overflow-hidden: the editor's link card can poke above. */}
                  <div className="mail-autoreply-card rounded-surface border border-stone-200">
                    {/* A reply that cannot carry its own subject gets no
                        box for one. A box that changes nothing is worse
                        than no box. */}
                    {(onAll ? chosen.every((a) => a.subjectSupported === false) : activeItem?.subjectSupported === false) ? null : (
                    <label className="flex items-center gap-2 border-b border-stone-200 bg-stone-50 px-4 py-2.5">
                      <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                        {t("subject")}
                      </span>
                      <input
                        type="text"
                        value={form.subject}
                        onChange={(e) =>
                          updateForm(active, { subject: e.target.value })
                        }
                        placeholder={t("autoReplySubjectPlaceholder")}
                        className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-stone-400"
                      />
                    </label>
                    )}
                    {/* The composer's own row, in the composer's own order.
                        Rendered before the editor, because Quill takes its
                        toolbar by id and the element has to be there first. */}
                    <ComposerToolbar
                      id="mail-autoreply-toolbar"
                      editorHandle={editorHandle}
                    />
                    <RichTextEditor
                      key={`${active}-${loadStamp}`}
                      className="mail-message-editor"
                      toolbarId="mail-autoreply-toolbar"
                      handleRef={editorHandle}
                      defaultValue={form.bodyHtml}
                      onChange={(html) => updateForm(active, { bodyHtml: html })}
                      placeholder={t("autoReplyBodyPlaceholder")}
                      minHeight={150}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4">
                    <p className="text-xs text-muted-foreground">
                      {t("autoReplyRate")}
                    </p>
                    <label className="flex shrink-0 items-center gap-1.5 text-xs text-stone-600">
                      <input
                        type="checkbox"
                        checked={form.restrictToContacts}
                        onChange={(e) =>
                          updateForm(active, { restrictToContacts: e.target.checked })
                        }
                      />
                      {t("onlySendToContacts")}
                    </label>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}</>
  );
}


/**
 * A reply changed outside the dialog while it is open: show it in that
 * mailbox's tab. Not while the reader has a change of their own not yet
 * saved, or on its way, for that mailbox; theirs is kept and wins on Save.
 */
function useReplyChangedElsewhere({
  open,
  itemsRef,
  formsRef,
  savingRef,
  setItems,
  setForms,
  setLoadStamp,
}: {
  open: boolean;
  itemsRef: React.MutableRefObject<AutoReplyDto[] | null>;
  formsRef: React.MutableRefObject<Record<string, FormState>>;
  savingRef: React.MutableRefObject<Set<string>>;
  setItems: React.Dispatch<React.SetStateAction<AutoReplyDto[] | null>>;
  setForms: React.Dispatch<React.SetStateAction<Record<string, FormState>>>;
  setLoadStamp: React.Dispatch<React.SetStateAction<number>>;
}) {
  React.useEffect(() => {
    if (!open) return;
    return onAutoReplyChanged<AutoReplyDto>((reply) => {
      const { account } = reply;
      if (savingRef.current.has(account)) return;
      const held = itemsRef.current?.find((a) => a.account === account);
      const form = formsRef.current[account];
      if (held && form && !sameForm(form, toFormState(held))) return;
      const next = itemsRef.current?.map((a) => (a.account === account ? reply : a)) ?? null;
      if (!next) return;
      itemsRef.current = next;
      setItems(next);
      setForms((prev) => ({ ...prev, [account]: toFormState(reply) }));
      // The editors are uncontrolled: remount them on the new words.
      setLoadStamp((n) => n + 1);
    });
  }, [open, itemsRef, formsRef, savingRef, setItems, setForms, setLoadStamp]);
}

/** The dialog's state: the mailboxes and their replies, the forms, the tabs, and saving. */
export function useAutoReplyDialogState({
  initialAccount,
  onSaved,
  open,
}: { initialAccount: AutoReplyDialogProps["initialAccount"]; onSaved: AutoReplyDialogProps["onSaved"]; open: AutoReplyDialogProps["open"] }) {
  const t = useMailT();
  const [items, setItems] = React.useState<AutoReplyDto[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [active, setActive] = React.useState<string | null>(null);
  const [forms, setForms] = React.useState<Record<string, FormState>>({});
  /*
    Changes wait for Save, as in every other settings dialog. An earlier
    version saved each change on its own, with a footer line to say so;
    readers found that confusing. Leaving with changes not saved asks first.
    One guard holds: a responder switched on with nothing written is not
    saved, and the footer says why, rather than answering people with an
    empty message.
  */
  const [saveStatus, setSaveStatus] = React.useState<"idle" | "saving" | "held" | "error">("idle");
  const formsRef = React.useRef(forms);
  React.useInsertionEffect(() => {
    formsRef.current = forms;
  });
  const itemsRef = React.useRef(items);
  React.useInsertionEffect(() => {
    itemsRef.current = items;
  });
  /*
    One save for each mailbox at a time. KU's Exchange refuses a save that
    starts while the one before is still on its way.
  */
  const savingRef = React.useRef(new Set<string>());
  // Remounts the rich text editors (uncontrolled) when fresh content arrives.
  const [loadStamp, setLoadStamp] = React.useState(0);
  /* The tabs name each mailbox the way the mail list does: the reader's own
     picture where they set one, and the shortest name that tells it apart. */
  const marks = useAccountMarks();
  const order = useAccountOrder();
  /** For the toolbar, which reaches the editor through it. */
  const editorHandle = React.useRef<RichTextEditorHandle | null>(null);
  /*
    And in the reader's own order, which is the one thing a row of mailboxes
    must never disagree about. They arrange it by dragging — on the folder
    rail, or on the tabs over the list — and a second row in the order the
    server happened to answer in is a row they have to read twice.
  */
  const tabs = React.useMemo(() => {
    if (!items) return [];
    const byAccount = new Map(items.map((a) => [a.account, a]));
    return sortAccountsByOrder(
      items.map((a) => a.account),
      order
    )
      .map((account) => byAccount.get(account))
      .filter((a): a is AutoReplyDto => a !== undefined);
  }, [items, order]);
  const tabLabels = React.useMemo(
    () => accountChipLabels(tabs.map((a) => a.account)),
    [tabs]
  );
  /** The mailboxes the All tab writes to: those with a reply to manage. */
  const editable = React.useMemo(
    () => tabs.filter((a) => !a.unavailable && !a.needsReconnect),
    [tabs]
  );
  const showAll = editable.length > 1;
  /** The mailboxes the All tab leaves out. Kept between visits. */
  const [leftOut, setLeftOut] = React.useState<string[]>(() => readLeftOut());
  /** The mailboxes the All tab writes to. Never none. */
  const chosen = React.useMemo(() => {
    const picked = editable.filter((a) => !leftOut.includes(a.account.toLowerCase()));
    return picked.length > 0 ? picked : editable;
  }, [editable, leftOut]);
  /** Set once the reader changes the All tab's reply in this visit. */
  const allTouchedRef = React.useRef(false);
  /** The mailboxes' replies differ now: the All tab says so. */
  const repliesDiffer = React.useMemo(() => {
    const withSubject = chosen.every((a) => a.subjectSupported !== false);
    const saved = chosen.map((a) => forms[a.account]).filter(Boolean);
    return saved.some((f) => !sameReply(f, saved[0], withSubject));
  }, [chosen, forms]);
  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setItems(null);
    setLoadError(null);
    setSaveStatus("idle");
    allTouchedRef.current = false;
    const stillLeftOut = readLeftOut();
    setLeftOut(stillLeftOut);
    setActive(initialAccount ?? null);
    (async () => {
      try {
        const res = await mailApiFetch("/api/mail/autoreply");
        const json = (await res.json()) as {
          autoReplies?: AutoReplyDto[];
          error?: string;
        };
        if (!res.ok || !json.autoReplies) {
          throw new Error(json.error || t("couldNotLoadAutoReply"));
        }
        if (cancelled) return;
        setItems(json.autoReplies);
        // The leading tab, not whichever mailbox the server answered with
        // first — the dialog opens on the tab the reader sees on the left.
        const ordered = sortAccountsByOrder(
          (json.autoReplies ?? []).map((a) => a.account),
          readAccountOrder()
        );
        const byAccount = new Map(json.autoReplies.map((a) => [a.account, a]));
        const writable = ordered.filter((e) => {
          const a = byAccount.get(e);
          return a && !a.unavailable && !a.needsReconnect;
        });
        const perAccount = Object.fromEntries(json.autoReplies.map((a) => [a.account, toFormState(a)]));
        // All starts from the reply of the leading mailbox it sets.
        const lead = writable.find((e) => !stillLeftOut.includes(e.toLowerCase())) ?? writable[0];
        const allForm = lead ? perAccount[lead] : undefined;
        setForms(allForm ? { ...perAccount, [ALL]: { ...allForm } } : perAccount);
        // With several mailboxes, the leading tab is All, as over the list.
        const first = writable.length > 1 ? ALL : ordered[0];
        setActive((current) => current ?? first ?? null);
        setLoadStamp((n) => n + 1);
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error
              ? err.message
              : t("couldNotLoadAutoReply")
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // `t` is not in the list. This effect loads the forms, and a run for a
    // new language removes what the reader typed. `t` is read only for the
    // text of an error.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialAccount]);
  useReplyChangedElsewhere({ open, itemsRef, formsRef, savingRef, setItems, setForms, setLoadStamp });
  /** The mailboxes whose form differs from what the mailbox holds. */
  const dirty = React.useMemo(
    () =>
      editable
        .map((a) => a.account)
        .filter((account) => {
          const form = forms[account];
          const held = items?.find((a) => a.account === account);
          return Boolean(form && held && !sameForm(form, toFormState(held)));
        }),
    [editable, forms, items]
  );
  const updateForm = (account: string, patch: Partial<FormState>) => {
    if (account === ALL) {
      updateAll(patch);
      return;
    }
    setForms((prev) => {
      const next = { ...prev[account], ...patch };
      // A last day before the first day is not a range anyone means. Move it
      // up to the first day rather than refuse the edit. Both dates are
      // yyyy-mm-dd, so they compare as strings. An empty last day means "no
      // end date" and must stay empty.
      if (next.firstDay && next.lastDay && next.lastDay < next.firstDay) {
        next.lastDay = next.firstDay;
      }
      return { ...prev, [account]: next };
    });
    if (saveStatus !== "saving") setSaveStatus("idle");
  };
  /** All: the same reply, whole, on every mailbox, each saved on its own. */
  const updateAll = (patch: Partial<FormState>) => {
    const current = formsRef.current[ALL];
    if (!current) return;
    const next = { ...current, ...patch };
    if (next.firstDay && next.lastDay && next.lastDay < next.firstDay) {
      next.lastDay = next.firstDay;
    }
    allTouchedRef.current = true;
    const accounts = chosen.map((a) => a.account);
    const written: Record<string, FormState> = { ...formsRef.current, [ALL]: next };
    for (const account of accounts) written[account] = { ...next };
    formsRef.current = written;
    setForms(written);
    if (saveStatus !== "saving") setSaveStatus("idle");
  };
  /**
   * Ticks or unticks a mailbox on the All tab. Once the All reply has been
   * changed, a mailbox ticked takes it, and one unticked goes back to what
   * it holds, so Save writes the All reply to the ticked mailboxes only.
   */
  const toggleUseFor = (account: string) => {
    const key = account.toLowerCase();
    const on = chosen.some((a) => a.account === account);
    if (on && chosen.length === 1) return;
    const next = on ? [...leftOut, key] : leftOut.filter((e) => e !== key);
    setLeftOut(next);
    writeLeftOut(next);
    if (!allTouchedRef.current) return;
    const held = itemsRef.current?.find((a) => a.account === account);
    const allForm = formsRef.current[ALL];
    const form = on ? (held ? toFormState(held) : undefined) : allForm ? { ...allForm } : undefined;
    if (!form) return;
    const written = { ...formsRef.current, [account]: form };
    formsRef.current = written;
    setForms(written);
  };
  /**
   * Save: every mailbox with a change, each on its own. True when all of
   * them are saved.
   */
  const saveAll = async (): Promise<boolean> => {
    const accounts = dirty.filter((account) => !savingRef.current.has(account));
    // Switched on with nothing written: save nothing, and say why.
    const empty = accounts.some((account) => {
      const form = formsRef.current[account];
      return form?.enabled && !form.bodyHtml.replace(/<[^>]*>/g, "").trim();
    });
    if (empty) {
      setSaveStatus("held");
      return false;
    }
    setSaveStatus("saving");
    const results = await Promise.all(
      accounts.map(async (account) => {
        savingRef.current.add(account);
        try {
          return await saveNow(account);
        } finally {
          savingRef.current.delete(account);
        }
      })
    );
    const ok = results.every(Boolean);
    setSaveStatus(ok ? "idle" : "error");
    return ok;
  };
  /** Writes one mailbox's reply. True when the mailbox took it. */
  const saveNow = async (account: string): Promise<boolean> => {
    const form = formsRef.current[account];
    if (!form) return true;
    const saved = itemsRef.current?.find((a) => a.account === account);
    try {
      const res = await mailApiFetch("/api/mail/autoreply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account,
          enabled: form.enabled,
          subject: form.subject,
          bodyHtml: form.bodyHtml,
          restrictToContacts: form.restrictToContacts,
          startTime: form.firstDay ? dateInputToMs(form.firstDay) : null,
          // Exclusive end: midnight after the chosen last day.
          endTime: form.lastDay ? dateInputToMs(form.lastDay, 1) : null,
        }),
      });
      const json = (await res.json()) as { autoReply?: AutoReplyDto; error?: string };
      if (!res.ok || !json.autoReply) {
        throw new Error(json.error || t("couldNotSaveAutoReply"));
      }
      // Announced only when the responder itself turned on or off.
      const wasEnabled = saved?.enabled ?? false;
      const withSaved = (prev: AutoReplyDto[] | null) =>
        prev?.map((a) => (a.account === account ? json.autoReply! : a)) ?? prev;
      itemsRef.current = withSaved(itemsRef.current);
      setItems(withSaved);
      onSaved(json.autoReply);
      if (json.autoReply.enabled !== wasEnabled) {
        toast.success(
          json.autoReply.enabled
            ? `Auto-reply on for ${account}`
            : `Auto-reply off for ${account}`
        );
      }
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("couldNotSaveAutoReply")
      );
      return false;
    }
  };
  return { active, chosen, dirty, editable, editorHandle, forms, items, loadError, loadStamp, marks, repliesDiffer, saveAll, saveStatus, setActive, setLoadStamp, showAll, t, tabLabels, tabs, toggleUseFor, updateForm };
}
