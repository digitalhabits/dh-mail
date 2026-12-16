"use client";

import { BellRing } from "lucide-react";

import { useMailT } from "@/lib/mail/i18n";

/** Quiet inline pill in the thread header while replies come through a pause. */
export function PauseWatchBanner({
  compact = false,
  label: customLabel,
  onStop,
}: {
  /** On narrow panes, show only the icon and Stop so short subjects stay on one line. */
  compact?: boolean;
  /** Override text (e.g. person or group pause watch). */
  label?: string;
  onStop: () => void;
}) {
  const t = useMailT();
  const label = customLabel ?? t("watchingWhilePaused");
  return (
    <div
      data-pause-watch-banner=""
      title={label}
      className="inline-flex shrink-0 self-center items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--mail-accent)_25%,transparent)] bg-[color-mix(in_srgb,var(--mail-accent)_10%,transparent)] px-2.5 py-0.5 text-xs leading-tight text-[var(--mail-accent)]"
    >
      <BellRing className="h-3 w-3 shrink-0" aria-hidden />
      {compact ? null : (
        <>
          <span className="whitespace-nowrap">{label}</span>
          <span aria-hidden className="opacity-45">·</span>
        </>
      )}
      <button
        type="button"
        className="font-medium underline-offset-2 hover:underline"
        onClick={onStop}
      >
        {t("watchingWhilePausedStop")}
      </button>
    </div>
  );
}
