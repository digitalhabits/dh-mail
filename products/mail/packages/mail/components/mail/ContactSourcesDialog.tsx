"use client";

import * as React from "react";
import { ArrowUpRight, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { toast } from "@/lib/mail/toast";

import { SettingsDialog, SettingsPane, SwitchTrack } from "@/components/mail/settings-ui";
import { openMailAccountsMenu } from "@/lib/mail/open-mail-accounts-menu";
import { Button } from "@/components/ui/button";
import { useMailT, type MailT } from "@/lib/mail/i18n";
import { mailHasTeamRecords } from "@/lib/mail/product-flavor";
import { teamWord } from "@/lib/mail/i18n-team";
import { TEAM_RECORDS_SOURCE } from "@/lib/mail/contact-suggestion";
import { mailConnectHref } from "@/lib/mail/connect-mailbox";
import { useMailConnect } from "@/components/mail/use-mail-connect";
import type { MailConnectProvider } from "@/lib/mail/host/contracts";
import { cn } from "@/lib/utils";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import {
  macContactsAuthorization,
  macContactsRequestAccess,
  openContactsPrivacySettings,
} from "@/lib/native-shell";
import { stopAskingForMacContacts } from "@/lib/mail/mac-contacts-ask";

export const OPEN_CONTACT_SOURCES_EVENT = "redd-mail-open-contact-sources";
export const CONTACTS_CHANGED_EVENT = "redd-mail-contacts-changed";

export function openContactSourcesDialog(detail?: {
  /** Opened from Settings: closing Back returns to that panel. */
  returnTo?: "settings";
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(OPEN_CONTACT_SOURCES_EVENT, { detail: detail ?? {} })
  );
}

function notifyContactsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CONTACTS_CHANGED_EVENT));
}

type SourceStatus = {
  key: string;
  kind: typeof TEAM_RECORDS_SOURCE | "google" | "outlook" | "history" | "mac";
  account: string;
  count: number;
  syncedAt: string | null;
  lastError: string | null;
  enabled: boolean;
  /** A Gmail on an app password: its Google contacts are not read. */
  appPassword?: boolean;
  /** Wanted, but the operating system has not allowed it yet. */
  needsAccess?: "ask" | "settings" | null;
};


function sourceTitle(source: SourceStatus, t: MailT): string {
  // The team's records are a source only on a build that has them (see
  // contact-sources), so this is a second lock on a door that is already
  // shut. The public app has no word of the team layer to show.
  if (source.kind === TEAM_RECORDS_SOURCE) {
    return (mailHasTeamRecords() && teamWord(t, "recordsSource")) || t("sourceContacts");
  }
  if (source.kind === "history") return t("sourceMailHistory");
  if (source.kind === "google") return t("sourceGoogleContacts");
  if (source.kind === "mac") return t("sourceMacContacts");
  return t("sourceOutlookContacts");
}

function formatCount(n: number): string {
  return n.toLocaleString();
}

function relativeSyncedAt(iso: string | null, t: MailT): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (mins < 1) return t("syncedJustNow");
  if (mins < 60) return t("syncedMinutesAgo", { count: mins });
  const hours = Math.round(mins / 60);
  if (hours < 48) return t("syncedHoursAgo", { count: hours });
  const days = Math.round(hours / 24);
  return t("syncedDaysAgo", { count: days });
}

function editLink(
  source: SourceStatus,
  t: MailT
): { href: string; label: string } | null {
  if (source.kind === TEAM_RECORDS_SOURCE) {
    // A page of the team's own site. A public build has no such page, so
    // the link would go nowhere even if the source somehow existed.
    const label = mailHasTeamRecords() ? teamWord(t, "editRecords") : null;
    return label ? { href: "/clients", label } : null;
  }
  if (source.kind === "google") {
    return {
      href: "https://contacts.google.com/",
      label: t("editAtGoogle"),
    };
  }
  if (source.kind === "outlook") {
    return {
      href: "https://outlook.live.com/people/",
      label: t("editAtOutlook"),
    };
  }
  return null;
}

/**
 * Which mailbox this source needs signing in again, or null.
 *
 * A contact source is a mailbox seen from another angle, so reconnecting it is
 * the same act as reconnecting the mailbox. It goes through the same seam, and
 * so does the same thing on every host.
 */
function reconnectTarget(
  source: SourceStatus
): { provider: MailConnectProvider; email: string } | null {
  if (source.kind === "google" && source.account) {
    return { provider: "gmail", email: source.account };
  }
  if (source.kind === "outlook" && source.account) {
    return { provider: "outlook", email: source.account };
  }
  return null;
}

/** The switch alone: the row's status word already says what it is doing. */
function SourceToggle({
  label,
  enabled,
  disabled,
  onChange,
}: {
  label: string;
  enabled: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!enabled)}
      className={cn("shrink-0 rounded-full", disabled && "opacity-60")}
    >
      <SwitchTrack on={enabled} className={enabled ? "bg-[var(--mail-switch-on)]" : "bg-stone-300"} />
    </button>
  );
}

function useContactSources(active: boolean) {
  const t = useMailT();
  const [sources, setSources] = React.useState<SourceStatus[] | null>(null);
  const [syncing, setSyncing] = React.useState(false);
  /** When Sync now was pressed, so a source's time says whether it is done. */
  const [syncStartedAt, setSyncStartedAt] = React.useState<number | null>(null);
  const [toggling, setToggling] = React.useState<string | null>(null);
  const { connecting, connect } = useMailConnect();

  const load = React.useCallback(async () => {
    try {
      const json = await apiJson<{ sources: SourceStatus[] }>(
        "/api/mail/contact-sources"
      );
      setSources(json.sources);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("couldNotLoadContactSources")
      );
    }
  }, [t]);

  React.useEffect(() => {
    if (active) void load();
  }, [active, load]);

  /*
    Said as it goes.

    A sync is a row of address books and then the sent mail of every
    mailbox, and the last part is slow — hundreds of requests per mailbox.
    The button spun for a minute with nothing said, so it looked stuck.
    Each source records its own time as it finishes, so while the sync
    runs the list is re-read every second or two: a finished source reads
    "synced just now", the one being read shows a spinner, and the footer
    counts them off.
  */
  React.useEffect(() => {
    if (!syncing) return;
    const id = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(id);
  }, [syncing, load]);

  const progress = React.useMemo(() => {
    if (!syncing || syncStartedAt == null || !sources) return null;
    // The order the sync runs in: the address books, the Mac book, then
    // the mail history of each mailbox.
    const rank = (kind: SourceStatus["kind"]) =>
      kind === "google" || kind === "outlook" ? 0 : kind === "mac" ? 1 : 2;
    const run = sources
      .filter((source) => source.enabled && source.kind !== TEAM_RECORDS_SOURCE)
      .map((source, index) => ({ source, index }))
      .sort((a, b) => rank(a.source.kind) - rank(b.source.kind) || a.index - b.index)
      .map((entry) => entry.source);
    const isDone = (source: SourceStatus) => {
      const at = source.syncedAt ? Date.parse(source.syncedAt) : NaN;
      return Number.isFinite(at) && at >= syncStartedAt - 1000;
    };
    const done = run.filter(isDone).length;
    const current = run.find((source) => !isDone(source)) ?? null;
    return { done, total: run.length, current };
  }, [syncing, syncStartedAt, sources]);

  const sync = async () => {
    setSyncing(true);
    setSyncStartedAt(Date.now());
    try {
      const json = await apiJson<{
        results: {
          ok: boolean;
          error?: string;
          account: string;
          source: string;
        }[];
      }>("/api/mail/contact-sources/sync", { method: "POST" });
      const failed = json.results.filter((r) => !r.ok);
      if (failed.length) {
        toast.error(
          failed[0].error || t("sourcesNeedReconnect")
        );
      } else {
        toast.success(t("contactSourcesUpdated"));
      }
      await load();
      notifyContactsChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("syncFailed"));
    } finally {
      setSyncing(false);
    }
  };

  /**
   * Get the address book readable, from wherever the reader asked.
   *
   * Turning the source on is the ask. macOS shows its prompt right there, and
   * if it has already been answered there is nothing to prompt — so this opens
   * the one pane that can change the answer instead of describing it.
   *
   * @returns true when the book can be read.
   */
  const allowMacContacts = async (): Promise<boolean> => {
    const status = await macContactsAuthorization();
    if (status === "authorized" || status === "limited") return true;

    if (status === "notDetermined") {
      const next = await macContactsRequestAccess();
      // Asked and answered, so Mail stops offering it anywhere else.
      stopAskingForMacContacts();
      if (next === "authorized" || next === "limited") return true;
    }

    await openContactsPrivacySettings();
    return false;
  };

  const toggle = async (key: string, enabled: boolean) => {
    setToggling(key);
    try {
      // Turning the Mac book on is what asks macOS. A source that cannot be
      // read must not be left showing On.
      if (key === "mac" && enabled && !(await allowMacContacts())) {
        await load();
        return;
      }
      const json = await apiJson<{ sources: SourceStatus[] }>(
        "/api/mail/contact-sources",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, enabled }),
        }
      );
      setSources(json.sources);
      notifyContactsChanged();
      // Newly allowed, and still empty until something reads it.
      if (key === "mac" && enabled) await sync();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("couldNotUpdate"));
    } finally {
      setToggling(null);
    }
  };

  return {
    t,
    sources,
    syncing,
    progress,
    toggling,
    connecting,
    connect,
    sync,
    toggle,
  };
}

/**
 * The footer sentence, or where the sync has got to while one runs. The
 * mail history pass is the slow one, and says so while it is the one running.
 */
function ContactSourcesFooterLine({
  book,
}: {
  book: ReturnType<typeof useContactSources>;
}) {
  const t = useMailT();
  const progress = book.progress;
  if (!progress) {
    // The most recent read across the sources that are on.
    const latest = (book.sources ?? [])
      .filter((source) => source.enabled && source.syncedAt)
      .map((source) => source.syncedAt as string)
      .sort()
      .pop();
    const synced = relativeSyncedAt(latest ?? null, t);
    return (
      <>
        {t("contactSourcesFooter")}
        {synced ? ` · ${synced}` : ""}
      </>
    );
  }
  const counting = t("syncingProgress", {
    done: Math.min(progress.done + 1, progress.total),
    total: progress.total,
  });
  return (
    <>
      {counting}
      {progress.current?.kind === "history" ? ` ${t("syncHistorySlow")}` : ""}
    </>
  );
}

function ContactSourcesSyncButton({
  syncing,
  onSync,
}: {
  syncing: boolean;
  onSync: () => void;
}) {
  const t = useMailT();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0 rounded-full"
      disabled={syncing}
      onClick={onSync}
    >
      {syncing ? (
        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
      ) : (
        <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
      )}
      {t("syncNow")}
    </Button>
  );
}

/**
 * One word for where a source stands, for the row's right-hand side.
 *
 * Each row says its name and one word, and the rest waits behind the
 * chevron. If every row says everything at once, the list says it five
 * times over.
 */
function sourceStatus(
  source: SourceStatus,
  t: MailT,
  needsReconnect: boolean,
  readingNow: boolean
): { text: string; tone: "muted" | "warn" } | null {
  if (readingNow) return { text: t("syncingSource"), tone: "muted" };
  if (source.appPassword) return { text: t("statusNotRead"), tone: "muted" };
  if (needsReconnect) return { text: t("reconnect").toLowerCase(), tone: "warn" };
  if (source.needsAccess) return { text: t("needsPermission"), tone: "warn" };
  if (source.kind === "history") return null;
  // The team records are read live, each time, so they never get a sync
  // time. Only a copied book can be "not synced yet"; this one said so
  // for ever.
  if (source.syncedAt == null && source.kind !== TEAM_RECORDS_SOURCE) {
    return { text: t("statusNotSynced"), tone: "muted" };
  }
  // A book whose last read failed keeps the count from the read before.
  // In grey, that looked like all was well; the reason is behind the
  // chevron.
  const tone = source.lastError ? "warn" : "muted";
  if (source.count === 0) return { text: t("statusEmpty"), tone };
  return {
    text:
      source.count === 1
        ? t("contactsCountOne")
        : t("contactsCountMany", { count: formatCount(source.count) }),
    tone,
  };
}

/**
 * A phrase written for the middle of a line ("· synced 5 min ago"), made
 * to start one: a capital, and a full stop unless it has its own.
 */
function sentence(phrase: string): string {
  const capped = phrase.charAt(0).toLocaleUpperCase() + phrase.slice(1);
  return /[.!?…]$/.test(capped) ? capped : `${capped}.`;
}

/** The address for a mailbox source; the book's name for the rest. */
function sourceName(source: SourceStatus, t: MailT): string {
  if ((source.kind === "google" || source.kind === "outlook") && source.account) {
    return source.account;
  }
  return sourceTitle(source, t);
}

function ContactSourcesList({
  sources,
  progress,
  toggling,
  connecting,
  connect,
  toggle,
  footer,
}: ReturnType<typeof useContactSources> & {
  /** On the Settings page: the rows go on one white card, with this as its foot. */
  footer?: React.ReactNode;
}) {
  const t = useMailT();
  const card = footer != null;
  const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
  const flip = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (sources == null) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-sm text-stone-400">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("loading")}
      </div>
    );
  }
  const list = (
    <ul className={card ? "divide-y divide-stone-200" : "flex flex-col gap-2"}>
      {sources.map((source) => {
        const link = editLink(source, t);
        const reconnect = reconnectTarget(source);
        const needsReconnect = Boolean(
          source.lastError?.toLowerCase().includes("reconnect")
        );
        const readingNow = progress?.current?.key === source.key;
        const status = sourceStatus(source, t, needsReconnect, readingNow);
        const open = expanded.has(source.key);
        const name = sourceName(source, t);
        const detailId = `contact-source-${source.key}`;

        // The one sentence behind the chevron: what the source holds, or
        // why it holds nothing.
        let explanation: React.ReactNode = null;
        if (source.kind === TEAM_RECORDS_SOURCE) {
          explanation = teamWord(t, "recordsExplain");
        } else if (source.kind === "history") {
          explanation = t("mailHistoryHint");
        } else if (source.kind === "mac" && source.needsAccess) {
          explanation =
            source.needsAccess === "ask"
              ? source.enabled
                ? t("macContactsWaiting")
                : t("macContactsAsk")
              : t("macContactsBlocked");
        } else if (source.appPassword) {
          explanation = t("contactsAppPassword");
        } else if (source.syncedAt == null) {
          explanation = sentence(t("contactsNotSyncedYet"));
        } else if (source.count === 0) {
          explanation = t("contactsNoneSaved");
        }
        // The footer says when the books were last read; a source with
        // contacts in it has nothing to add but its edit link.
        const canOpenSettings =
          source.kind === "mac" && source.needsAccess === "settings";
        const hasDetail = Boolean(
          explanation || link || source.lastError || canOpenSettings
        );

        return (
          <li
            key={source.key}
            className={cn(
              !card && "rounded-surface bg-[var(--mail-chrome)]",
              !source.enabled && "opacity-55"
            )}
          >
            <div className={cn("flex items-center gap-3", card ? "px-5 py-4" : "px-4 py-3")}>
              <button
                type="button"
                aria-expanded={hasDetail ? open : undefined}
                aria-controls={hasDetail ? detailId : undefined}
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
                onClick={() => hasDetail && flip(source.key)}
              >
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-stone-900",
                    card ? "text-[15px]" : "text-sm font-semibold"
                  )}
                >
                  {name}
                </span>
                {status ? (
                  <span
                    className={cn(
                      "shrink-0 text-sm tabular-nums",
                      status.tone !== "warn"
                        ? "text-stone-500"
                        : card
                          ? "rounded-full bg-red-50 px-3 py-0.5 font-medium text-red-700"
                          : "text-amber-700"
                    )}
                  >
                    {status.text}
                  </span>
                ) : null}
              </button>
              <SourceToggle
                label={name}
                enabled={source.enabled}
                disabled={toggling === source.key}
                onChange={(next) => void toggle(source.key, next)}
              />
              {hasDetail ? (
                <button
                  type="button"
                  aria-label={open ? t("hideDetails") : t("details")}
                  aria-expanded={open}
                  aria-controls={detailId}
                  className="-mr-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-stone-400 hover:bg-stone-200/60 hover:text-stone-700"
                  onClick={() => flip(source.key)}
                >
                  <ChevronRight
                    className={cn(
                      "h-4 w-4 transition-transform",
                      open && "rotate-90"
                    )}
                    aria-hidden
                  />
                </button>
              ) : (
                // Keeps the switches in one column when a row has no chevron.
                <span aria-hidden className="-mr-1.5 h-7 w-7 shrink-0" />
              )}
            </div>

            {open && hasDetail ? (
              <div
                id={detailId}
                className={cn(
                  "border-t border-stone-200 pb-3.5 pt-3 text-sm leading-relaxed text-stone-500",
                  card ? "mx-5" : "mx-4"
                )}
              >
                <p>
                  {explanation}
                  {link ? (
                    <>
                      {" "}
                      <a
                        href={link.href}
                        target={link.href.startsWith("http") ? "_blank" : undefined}
                        rel={link.href.startsWith("http") ? "noreferrer" : undefined}
                        className="inline-flex items-center gap-0.5 font-semibold text-teal-700 hover:underline"
                      >
                        {link.label}
                        <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                      </a>
                    </>
                  ) : null}
                  {canOpenSettings ? (
                    <>
                      {" · "}
                      <button
                        type="button"
                        className="font-semibold text-teal-700 hover:underline"
                        onClick={() => void openContactsPrivacySettings()}
                      >
                        {t("openSystemSettings")}
                      </button>
                    </>
                  ) : null}
                </p>
                {source.lastError ? (
                  <p className="mt-1 text-amber-700">
                    {source.lastError}
                    {needsReconnect && reconnect ? (
                      <>
                        {" · "}
                        <a
                          href={mailConnectHref(reconnect.provider, reconnect.email)}
                          onClick={(event) => {
                            event.preventDefault();
                            connect(reconnect.provider, reconnect.email);
                          }}
                          className="font-semibold underline"
                        >
                          {connecting ? t("opening") : t("reconnect")}
                        </a>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
  if (!card) return list;
  return (
    <div className="mail-settings-group overflow-hidden rounded-surface bg-white">
      {list}
      {/* The card's foot, a shade off the rows, as in Snooze & schedule. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-stone-200 bg-stone-50 px-5 py-3">
        {footer}
      </div>
    </div>
  );
}

/**
 * Contact sources, as the Contacts category in Settings.
 *
 * A second dialog in the middle of the window made the same surface jump.
 * This one is a page of the settings popover, under the Settings button.
 */
export function ContactSourcesPanel() {
  const book = useContactSources(true);
  const t = book.t;
  return (
    <SettingsPane title={t("contactSources")} description={t("settingsContactsHint")}>
      <ContactSourcesList
        {...book}
        footer={
          <>
            <p className="min-w-0 flex-1 text-sm leading-relaxed text-stone-500">
              <ContactSourcesFooterLine book={book} />
            </p>
            <ContactSourcesSyncButton
              syncing={book.syncing}
              onSync={() => void book.sync()}
            />
          </>
        }
      />
    </SettingsPane>
  );
}

/**
 * The standalone dialog. The recipient field still opens this, and it
 * closes to nothing.
 */
export function ContactSourcesDialog({
  open,
  onClose,
  onBack,
}: {
  open: boolean;
  onClose: () => void;
  onBack?: () => void;
}) {
  const book = useContactSources(open);
  const t = book.t;
  if (!open) return null;
  return (
    <SettingsDialog
      title={t("contactSources")}
      onBack={onBack}
      backLabel={t("settings")}
      onClose={onClose}
      width="w-[480px]"
      footer={
        <>
          <p className="mr-auto pl-4 text-xs leading-relaxed text-stone-400">
            <ContactSourcesFooterLine book={book} />
          </p>
          <ContactSourcesSyncButton
            syncing={book.syncing}
            onSync={() => void book.sync()}
          />
        </>
      }
    >
      <ContactSourcesList {...book} />
    </SettingsDialog>
  );
}

/** Mount once; opens when typeahead footer or accounts menu asks. */
export function ContactSourcesDialogHost() {
  const [open, setOpen] = React.useState(false);
  const [returnTo, setReturnTo] = React.useState<"settings" | null>(null);

  React.useEffect(() => {
    const onOpen = (event: Event) => {
      const detail =
        event instanceof CustomEvent
          ? (event.detail as { returnTo?: string } | undefined)
          : undefined;
      setReturnTo(detail?.returnTo === "settings" ? "settings" : null);
      setOpen(true);
    };
    window.addEventListener(OPEN_CONTACT_SOURCES_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_CONTACT_SOURCES_EVENT, onOpen);
  }, []);

  const close = () => {
    setOpen(false);
    setReturnTo(null);
  };

  return (
    <ContactSourcesDialog
      open={open}
      onClose={close}
      onBack={
        returnTo === "settings"
          ? () => {
              close();
              openMailAccountsMenu({ category: "contacts" });
            }
          : undefined
      }
    />
  );
}
