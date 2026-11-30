"use client";

import { AlertTriangle, Clock, Loader2 } from "lucide-react";

import { useMailT } from "@/lib/mail/i18n";

export type OutboxStatus = "sending" | "waiting" | "stuck" | "unconfirmed" | "failed";

function CaptionAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <>
      <span aria-hidden>·</span>
      <button
        type="button"
        className="font-medium underline-offset-2 hover:underline"
        onClick={onClick}
      >
        {label}
      </button>
    </>
  );
}

/** Under a message of ours on its way: Sending, Waiting for connection, Delivery not confirmed, or Not sent. */
export function SendStatusCaption({
  status,
  error,
  onRetry,
  onEdit,
  onCancel,
}: {
  status: OutboxStatus | undefined;
  error?: string;
  onRetry?: () => void;
  onEdit?: () => void;
  onCancel?: () => void;
}) {
  const t = useMailT();
  if (status === "sending") {
    return (
      <div className="mt-1 flex items-center gap-1.5 px-1 text-[11px] font-medium text-[var(--mail-own-ink)]">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
        <span>{t("sending")}</span>
      </div>
    );
  }
  if (status === "waiting" || status === "stuck") {
    return (
      <div
        className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-[11px] text-amber-700"
        title={error}
      >
        <Clock className="h-3 w-3 shrink-0" aria-hidden />
        <span className="font-medium">{t("waitingForConnection")}</span>
        {onRetry ? <CaptionAction label={t("tryNow")} onClick={onRetry} /> : null}
        {onEdit ? <CaptionAction label={t("edit")} onClick={onEdit} /> : null}
        {onCancel ? <CaptionAction label={t("cancel")} onClick={onCancel} /> : null}
      </div>
    );
  }
  if (status === "unconfirmed") {
    return (
      <div
        className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-[11px] text-amber-700"
        title={error}
      >
        <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
        <span className="font-medium">{t("unconfirmedSend")}</span>
        {onRetry ? <CaptionAction label={t("checkSent")} onClick={onRetry} /> : null}
        {onEdit ? <CaptionAction label={t("edit")} onClick={onEdit} /> : null}
        {onCancel ? <CaptionAction label={t("delete")} onClick={onCancel} /> : null}
      </div>
    );
  }
  if (status === "failed") {
    return (
      <div
        className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-[11px] text-red-600/90"
        title={error}
      >
        <span>{t("notSent")}</span>
        {onRetry ? <CaptionAction label={t("retry")} onClick={onRetry} /> : null}
        {onEdit ? <CaptionAction label={t("edit")} onClick={onEdit} /> : null}
        {onCancel ? <CaptionAction label={t("delete")} onClick={onCancel} /> : null}
      </div>
    );
  }
  return null;
}
