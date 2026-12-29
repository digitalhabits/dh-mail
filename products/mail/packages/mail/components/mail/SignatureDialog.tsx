"use client";

import * as React from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "@/lib/mail/toast";

import {
  SettingsDialog,
  SettingsGroup,
  settingsPrimaryButton,
  settingsSecondaryButton,
} from "@/components/mail/settings-ui";
import { SignatureContent } from "@/components/mail/signature-view";
import { RichTextEditor, type RichTextEditorHandle } from "@/components/ui/RichTextEditor";
import { ComposerToolbar } from "@/components/mail/ComposerToolbar";
import {
  useComposerFileDrop,
  useComposerPaste,
} from "@/components/mail/draft-attachments";
import { dataUrlTooBig } from "@/lib/mail/inline-paste";
import { mailApiJson as apiJson } from "@/lib/mail/api";
import { useMailT } from "@/lib/mail/i18n";
import {
  defaultsOf,
  EMPTY_BOOK,
  mailboxesSigningWith,
  settingsFromBook,
  withDefaults,
  withoutSignature,
  withSignature,
  type MailSignatureSettings,
  type SavedSignature,
  type SignatureBook,
  type SignatureDefaults,
} from "@/lib/mail/signature-book";
import { readOnReplies } from "@/lib/mail/signature-rules";
import { cn } from "@/lib/utils";
import {
  htmlToPlainText,
  isLikelyHtml,
  normalizeEditorHtml,
} from "@/lib/client-email-html";

export type SignatureSettings = MailSignatureSettings;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const MARKDOWN_LINK = /\[([^\]]+)\]\(([^)]+)\)/g;

/** Legacy plain-text signatures (with [text](url) links) as Quill HTML. */
export function signatureToEditorHtml(signature: string): string {
  const trimmed = signature.trim();
  if (!trimmed) return "";
  if (isLikelyHtml(trimmed)) return normalizeEditorHtml(trimmed);
  return trimmed
    .split("\n")
    .map((line) => {
      let html = "";
      let lastIndex = 0;
      for (const match of line.matchAll(MARKDOWN_LINK)) {
        html += escapeHtml(line.slice(lastIndex, match.index));
        html += `<a href="${escapeHtml(match[2])}">${escapeHtml(match[1])}</a>`;
        lastIndex = match.index + match[0].length;
      }
      html += escapeHtml(line.slice(lastIndex));
      return `<p>${html || "<br>"}</p>`;
    })
    .join("");
}


/** One mailbox's settings, shared by the composers. This dialog refreshes it. */
const settingsCache = new Map<string, SignatureSettings>();

export async function fetchSignatureSettings(
  account: string
): Promise<SignatureSettings> {
  const cached = settingsCache.get(account);
  if (cached) return cached;
  const json = await apiJson<SignatureSettings>(
    `/api/mail/signature?account=${encodeURIComponent(account)}`
  );
  const settings: SignatureSettings = {
    signature: json.signature,
    // A store older than the named signatures has one for both.
    replySignature: json.replySignature ?? json.signature,
    includeOnNew: json.includeOnNew,
    // And one older still answers with the tick, not the word.
    onReplies: readOnReplies(json),
  };
  settingsCache.set(account, settings);
  return settings;
}

/** The same settings as a reply or a forward sees them: its own signature. */
export function replySignatureSettings(settings: SignatureSettings): SignatureSettings {
  return { ...settings, signature: settings.replySignature };
}

export async function fetchSignatureBook(accounts: string[]): Promise<SignatureBook> {
  const query = accounts.map((a) => `account=${encodeURIComponent(a)}`).join("&");
  const json = await apiJson<Partial<SignatureBook>>(`/api/mail/signatures?${query}`);
  return { signatures: json.signatures ?? [], defaults: json.defaults ?? {} };
}

/** A signature open in the editor. No id yet: a new one. */
type Editing = { id: string | null; name: string; html: string };

const newId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * The signatures by name, and what each mailbox signs with.
 *
 * Two cards, as Outlook has them: the signatures themselves, and then for
 * each mailbox which one goes on new messages and which one on replies. A
 * message can carry any of them (signature-button.tsx); a default is only
 * where it starts.
 *
 * Every choice is saved as it is made. Only the editor has a Save.
 */
export function SignatureDialog({
  open,
  accounts,
  onClose,
  onSaved,
}: {
  open: boolean;
  accounts: string[];
  onClose: () => void;
  /** Told for each mailbox, whenever anything is saved. */
  onSaved: (account: string, settings: SignatureSettings) => void;
}) {
  const t = useMailT();
  const [book, setBook] = React.useState<SignatureBook | null>(null);
  const [editing, setEditing] = React.useState<Editing | null>(null);
  const [saving, setSaving] = React.useState(false);

  /*
    The addresses as one string. The caller can give a new list with the same
    addresses at each sync, and a new list must not count as a change: it put
    the editor away while a signature was written (reported 2026-11-18).
  */
  const accountsKey = accounts.join("\n");

  // Only a dialog that opens starts at the list.
  React.useEffect(() => {
    if (!open) return;
    setEditing(null);
    setBook(null);
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchSignatureBook(accountsKey ? accountsKey.split("\n") : [])
      .catch(() => null)
      .then((next) => {
        if (cancelled) return;
        if (next) setBook(next);
        else toast.error(t("signaturesNotLoaded"));
      });
    return () => {
      cancelled = true;
    };
  }, [open, accountsKey, t]);

  const persist = async (next: SignatureBook): Promise<boolean> => {
    const previous = book;
    setBook(next);
    try {
      await apiJson("/api/mail/signatures", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      for (const account of accounts) {
        const settings = settingsFromBook(next, account);
        if (!settings) continue;
        settingsCache.set(account, settings);
        onSaved(account, settings);
      }
      return true;
    } catch (err) {
      // Back to what it was: a choice that stayed on the screen while the
      // setting behind it did not is worse than one that springs back.
      setBook(previous);
      toast.error(err instanceof Error ? err.message : t("couldNotSave"));
      return false;
    }
  };

  const remove = async (signature: SavedSignature) => {
    if (!book) return;
    const before = book;
    if (!(await persist(withoutSignature(book, signature.id)))) return;
    toast.success(t("signatureDeleted", { name: signature.name }), {
      action: { label: t("undo"), onClick: () => void persist(before) },
    });
  };

  if (!open) return null;

  if (editing) {
    return (
      <SignatureEditor
        editing={editing}
        saving={saving}
        onCancel={() => setEditing(null)}
        onSave={async (name, html) => {
          setSaving(true);
          const signature = { id: editing.id ?? newId(), name, html };
          const ok = await persist(withSignature(book ?? EMPTY_BOOK, signature, accounts));
          setSaving(false);
          if (!ok) return;
          toast.success(t("signatureSaved"));
          setEditing(null);
        }}
      />
    );
  }

  return (
    <SettingsDialog
      title={t("signatures")}
      subtitle={t("signaturesSubtitle")}
      onClose={onClose}
      width="w-[600px]"
      footer={
        <button type="button" className={settingsPrimaryButton} onClick={onClose}>
          {t("done")}
        </button>
      }
    >
      {book ? (
        <div className="flex flex-col gap-5">
          <SettingsGroup>
            {book.signatures.map((signature) => (
              <SignatureCard
                key={signature.id}
                signature={signature}
                usedBy={mailboxesSigningWith(book, signature.id, accounts)}
                onEdit={() =>
                  setEditing({ id: signature.id, name: signature.name, html: signatureToEditorHtml(signature.html) })
                }
                onDelete={() => void remove(signature)}
              />
            ))}
            <button
              type="button"
              className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium text-teal-700 hover:underline"
              onClick={() => setEditing({ id: null, name: "", html: "" })}
            >
              <Plus className="h-4 w-4" aria-hidden />
              {t("newSignature")}
            </button>
          </SettingsGroup>
          {book.signatures.length ? (
            <section>
              <h3 className="mb-1.5 text-sm font-semibold text-stone-800">{t("defaultSignatures")}</h3>
              <SettingsGroup>
                {accounts.map((account) => (
                  <AccountDefaults
                    key={account}
                    account={account}
                    signatures={book.signatures}
                    defaults={defaultsOf(book, account)}
                    onChange={(patch) => void persist(withDefaults(book, account, patch))}
                  />
                ))}
              </SettingsGroup>
            </section>
          ) : null}
        </div>
      ) : (
        <p className="py-8 text-center text-sm text-stone-400">{t("loading")}</p>
      )}
    </SettingsDialog>
  );
}

/** One signature: its name, who signs with it, and how it looks. */
function SignatureCard({
  signature,
  usedBy,
  onEdit,
  onDelete,
}: {
  signature: SavedSignature;
  usedBy: string[];
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useMailT();
  return (
    <div className="px-4 py-3.5" data-signature-card={signature.id}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-stone-800">{signature.name}</p>
          {usedBy.length ? (
            <p className="truncate text-xs text-stone-500" title={usedBy.join(", ")}>
              {t("signatureUsedBy", { accounts: usedBy.join(", ") })}
            </p>
          ) : null}
        </div>
        <span className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            className="text-sm text-teal-700 underline-offset-2 hover:underline"
            aria-label={`${t("edit")}: ${signature.name}`}
            onClick={onEdit}
          >
            {t("edit")}
          </button>
          <button
            type="button"
            className="rounded p-1 text-stone-500 hover:text-stone-800"
            title={t("deleteSignature")}
            aria-label={`${t("deleteSignature")}: ${signature.name}`}
            onClick={onDelete}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </div>
      {/* On white, because the signature is a piece of the mail and the
          mail is white. The card around it is chrome. */}
      <div className="mail-light-surface mt-2 max-h-24 overflow-y-auto rounded-control border border-stone-200 bg-white px-3 py-2.5">
        <SignatureContent signature={signature.html} />
      </div>
    </div>
  );
}

/** What one mailbox signs with: on new messages, and on replies and forwards. */
function AccountDefaults({
  account,
  signatures,
  defaults,
  onChange,
}: {
  account: string;
  signatures: SavedSignature[];
  defaults: SignatureDefaults;
  onChange: (patch: Partial<SignatureDefaults>) => void;
}) {
  const t = useMailT();
  return (
    <div className="px-4 py-3.5">
      <p className="truncate text-sm font-semibold text-stone-800">{account}</p>
      <div className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2 text-sm text-stone-700">
        <span>{t("signatureNewMessages")}</span>
        <SignatureSelect
          label={`${t("signatureNewMessages")}: ${account}`}
          signatures={signatures}
          value={defaults.fresh}
          onChange={(fresh) => onChange({ fresh })}
        />
        <span>{t("signatureReplies")}</span>
        <span className="flex flex-wrap items-center gap-2">
          <SignatureSelect
            label={`${t("signatureReplies")}: ${account}`}
            signatures={signatures}
            value={defaults.reply}
            onChange={(reply) => onChange({ reply })}
          />
          {defaults.reply ? (
            <RepliesChoice value={defaults.onReplies} onChange={(onReplies) => onChange({ onReplies })} />
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** A menu the operating system draws, as the theme has in Settings. */
function SignatureSelect({
  label,
  signatures,
  value,
  onChange,
}: {
  label: string;
  signatures: SavedSignature[];
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const t = useMailT();
  return (
    <select
      aria-label={label}
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      className="h-8 w-56 max-w-full truncate rounded-control border border-stone-300 bg-white px-2 text-sm text-stone-800"
    >
      <option value="">{t("noSignature")}</option>
      {signatures.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );
}

/**
 * How much of a conversation the signature goes on.
 *
 * The answer people want is the first one: sign the message that introduces
 * you, and leave the back and forth after it plain.
 */
function RepliesChoice({
  value,
  onChange,
}: {
  value: SignatureDefaults["onReplies"];
  onChange: (next: SignatureDefaults["onReplies"]) => void;
}) {
  const t = useMailT();
  const options = [
    { key: "first" as const, label: t("onRepliesFirst") },
    { key: "every" as const, label: t("onRepliesEvery") },
  ];
  return (
    <span className="flex items-center rounded-control border border-stone-200 bg-stone-50 p-0.5">
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          aria-pressed={value === option.key}
          className={cn(
            "rounded-inner px-2.5 py-1 text-xs font-medium transition",
            value === option.key ? "bg-white text-stone-900 shadow-sm" : "text-stone-500 hover:text-stone-800"
          )}
          onClick={() => onChange(option.key)}
        >
          {option.label}
        </button>
      ))}
    </span>
  );
}

/** A signature's name and its words. */
function SignatureEditor({
  editing,
  saving,
  onCancel,
  onSave,
}: {
  editing: Editing;
  saving: boolean;
  onCancel: () => void;
  onSave: (name: string, html: string) => void;
}) {
  const t = useMailT();
  const [name, setName] = React.useState(editing.name);
  const [draft, setDraft] = React.useState(editing.html);
  const [missing, setMissing] = React.useState<"name" | "words" | null>(null);
  const signatureEditor = React.useRef<RichTextEditorHandle | null>(null);

  /*
    A picture, a logo say, dropped or pasted into the signature goes in at
    the caret. The editor does not do this itself: the composers each do it
    for their own editor, and turn the editor's own handling off (see
    `uploader` in RichTextEditor). Anything that is not a picture has no
    place to go, because a signature has no attachments.
  */
  const insertSignatureImage = React.useCallback(
    (dataUrl: string) => {
      if (dataUrlTooBig(dataUrl)) {
        toast.error(t("signaturePictureTooBig"));
        return;
      }
      signatureEditor.current?.insertImage(dataUrl);
    },
    [t]
  );
  /** Files that did not go in at the pointer: pictures go in at the caret. */
  const signatureFiles = React.useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.some((f) => !f.type.startsWith("image/"))) {
        toast.error(t("signaturePicturesOnly"));
      }
      for (const file of list.filter((f) => f.type.startsWith("image/"))) {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string") insertSignatureImage(reader.result);
        };
        reader.readAsDataURL(file);
      }
    },
    [t, insertSignatureImage]
  );
  // No drop overlay: it says "attach", and a signature has no attachments.
  const { dropHandlers: signatureDropHandlers } =
    useComposerFileDrop(signatureFiles, {
      caretToPoint: (x, y) =>
        signatureEditor.current?.caretToPoint(x, y) ?? false,
      insert: insertSignatureImage,
    });
  const { pasteHandlers: signaturePasteHandlers } = useComposerPaste(
    signatureFiles,
    insertSignatureImage
  );

  const save = () => {
    if (!name.trim()) {
      setMissing("name");
      return;
    }
    // A cleared editor still reports `<p><br></p>`. A logo with no words is
    // not empty.
    const html =
      htmlToPlainText(draft).trim() || /<img\b/i.test(draft) ? normalizeEditorHtml(draft).trim() : "";
    if (!html) {
      setMissing("words");
      return;
    }
    onSave(name.trim(), html);
  };

  return (
    <SettingsDialog
      title={t(editing.id ? "editSignature" : "newSignature")}
      onClose={onCancel}
      width="w-[600px]"
      footer={
        <>
          <button type="button" className={settingsSecondaryButton} onClick={onCancel}>
            {t("cancel")}
          </button>
          <button type="button" className={settingsPrimaryButton} disabled={saving} onClick={save}>
            {saving ? t("saving") : t("save")}
          </button>
        </>
      }
    >
      <label className="mb-3 block text-sm text-stone-700">
        <span className="mb-1 block font-semibold text-stone-800">{t("signatureName")}</span>
        <input
          type="text"
          autoFocus={!editing.id}
          value={name}
          placeholder={t("signatureNamePlaceholder")}
          onChange={(e) => {
            setName(e.target.value);
            setMissing(null);
          }}
          className="h-9 w-full rounded-control border border-stone-300 bg-white px-2.5 text-sm text-stone-900"
        />
      </label>
      <div
        className="relative rounded-control bg-white"
        {...signatureDropHandlers}
        {...signaturePasteHandlers}
      >
        {/* The composer's own row: emoji, bold, italic, underline, link
            and Aa, so a signature is written with the same tools as the
            message it ends. The editor binds to it by id. */}
        <div className="signature-toolbar border-b border-stone-200 px-2 py-1">
          <ComposerToolbar id="mail-signature-toolbar" editorHandle={signatureEditor} />
        </div>
        <RichTextEditor
          key={editing.id ?? "new"}
          className="signature-editor"
          toolbarId="mail-signature-toolbar"
          handleRef={signatureEditor}
          defaultValue={editing.html}
          onChange={(html) => {
            setDraft(html);
            setMissing(null);
          }}
          placeholder={t("signaturePlaceholder")}
          minHeight={130}
        />
      </div>
      <p className="mt-2 min-h-5 text-sm text-red-600" role="status">
        {missing ? t(missing === "name" ? "signatureNeedsName" : "signatureNeedsWords") : ""}
      </p>
    </SettingsDialog>
  );
}
