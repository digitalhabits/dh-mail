"use client";

/**
 * The words to type before a pause can be ended early.
 *
 * The typing gate of Digital Habits: Blocker's "To stop early", for Mail:
 * the words are shown, the reader types them, and fetching starts again only
 * when they match. What is typed is tidied (no leading space, single spaces),
 * pasting and dropping are refused, the part typed right is marked, and the
 * first wrong letter is shown in red.
 *
 * `requestUnpauseChallenge(count)` asks, and returns true once the words are
 * typed, or false when the reader cancels. `UnpauseChallengeHost`, mounted in
 * each window that can ask for words, draws the dialog. Without a mounted host,
 * `requestUnpauseChallenge` returns false so friction cannot bypass when words
 * are required.
 */

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";

import { Button } from "@/components/ui/button";
import { useMailT } from "@/lib/mail/i18n";
import { useMailColorMode } from "@/lib/mail/theme";
import { cn } from "@/lib/utils";
import {
  correctPrefixLength,
  normaliseUnpauseWords,
  randomUnpauseWords,
  tidyTyped,
} from "@/lib/mail/unpause-friction";

/** The dialog's words: ending a pause early, unless the caller says otherwise. */
export type ChallengeCopy = { title: string; lead: string; confirm: string; hint?: string };

type Ask = (count: number, copy?: ChallengeCopy) => Promise<boolean>;
const hosts: Ask[] = [];

/** True once the reader has typed `count` random words; false on cancel or when no host is mounted. */
export function requestUnpauseChallenge(count: number, copy?: ChallengeCopy): Promise<boolean> {
  if (normaliseUnpauseWords(count) === 0) return Promise.resolve(true);
  const active = hosts[hosts.length - 1];
  if (!active) return Promise.resolve(false);
  return active(count, copy);
}

type Pending = { target: string; copy?: ChallengeCopy; resolve: (ok: boolean) => void };

export function UnpauseChallengeHost() {
  const t = useMailT();
  const colorMode = useMailColorMode();
  const [pending, setPending] = React.useState<Pending | null>(null);
  const [typed, setTyped] = React.useState("");
  const inputRef = React.useRef<HTMLTextAreaElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);

  // When opened from a popover or context menu, focus the textarea after the
  // menu closes and hold it there so macOS WebKit does not return focus to the trigger.
  React.useEffect(() => {
    if (!pending) return;
    const claim = () => {
      const box = inputRef.current;
      if (!box) return;
      const active = document.activeElement;
      if (active && contentRef.current?.contains(active)) return;
      box.focus();
    };
    claim();
    const raf = requestAnimationFrame(() => claim());
    const t1 = window.setTimeout(claim, 40);
    const t2 = window.setTimeout(claim, 120);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [pending]);

  React.useEffect(() => {
    const ask: Ask = (count, copy) =>
      new Promise<boolean>((resolve) => {
        setTyped("");
        setPending((prior) => {
          // A second ask while one is open replaces it; the first is a no.
          prior?.resolve(false);
          return { target: randomUnpauseWords(count), copy, resolve };
        });
      });
    hosts.push(ask);
    return () => {
      const idx = hosts.lastIndexOf(ask);
      if (idx >= 0) hosts.splice(idx, 1);
    };
  }, []);

  const finish = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
    setTyped("");
  };

  const target = pending?.target ?? "";
  const done = Boolean(target) && typed === target;

  return (
    <DialogPrimitive.Root
      open={pending != null}
      onOpenChange={(open) => {
        if (!open) finish(false);
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[2200] bg-[#1b3d4a]/20" />
        <DialogPrimitive.Content
          ref={contentRef}
          // The shell's colours, which the portal on <body> leaves behind: as MenuShell.
          data-theme={colorMode}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
          }}
          className="mail-shell mail-popover fixed left-1/2 top-1/2 z-[2201] w-[calc(100%-3rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-dialog border border-stone-200 bg-white p-5 shadow-xl"
        >
          <DialogPrimitive.Title className="text-base font-semibold text-stone-900">
            {pending?.copy?.title ?? t("unpauseTitle")}
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="mt-2 text-sm text-stone-600">
            {pending?.copy?.lead ?? t("unpauseLead")}
          </DialogPrimitive.Description>
          <ChallengeTyping
            inputRef={inputRef}
            target={target}
            typed={typed}
            onTyped={setTyped}
            label={pending?.copy?.lead ?? t("unpauseLead")}
            onEnter={() => {
              if (done) finish(true);
            }}
          />
          {pending?.copy?.hint ? (
            <p className="mt-3 text-xs text-stone-500">{pending.copy.hint}</p>
          ) : null}
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => finish(false)}>
              {t("cancel")}
            </Button>
            <Button type="button" disabled={!done} onClick={() => finish(true)}>
              {pending?.copy?.confirm ?? t("unpauseConfirm")}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * Scroll the words so a point in them sits about a third of the way down,
 * as Blocker does (override-challenge.js). Set on scrollTop, snapped to
 * whole lines: a fractional scroll while the text changes drew a smeared
 * line in WebKit until the next key.
 */
function scrollWordsTo(box: HTMLElement, contentY: number): void {
  const view = box.clientHeight;
  if (view <= 0) return;
  const style = getComputedStyle(box);
  const line = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 14) * 1.6;
  const snapped = Math.round((contentY - view * 0.35) / line) * line;
  const next = Math.max(0, Math.min(box.scrollHeight - view, snapped));
  if (Math.abs(box.scrollTop - next) >= 0.5) box.scrollTop = next;
}

/**
 * The words, and the box to type them in: the typed part marked, the first
 * wrong letter in red, pasting and dropping refused. The dialog uses it, and
 * so do the pause panels when a change would loosen a running pause.
 *
 * The words are held to 120px and follow the typing, as in Blocker: a
 * hundred words stood as a wall taller than the menu around them.
 */
export function ChallengeTyping({
  inputRef,
  target,
  typed,
  onTyped,
  label,
  onEnter,
  rows = 3,
}: {
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  target: string;
  typed: string;
  onTyped: (value: string) => void;
  label: string;
  /** Enter in the box: the caller decides whether it is done. */
  onEnter: () => void;
  rows?: number;
}) {
  const t = useMailT();
  const correct = correctPrefixLength(typed, target);
  const wrongAt = correct < typed.length ? correct : -1;
  const wordsRef = React.useRef<HTMLDivElement | null>(null);
  const markRef = React.useRef<HTMLSpanElement | null>(null);
  // After the paint, in the next frame, as Blocker does: the mark has its
  // place by then.
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const box = wordsRef.current;
      const mark = markRef.current;
      if (!box || !mark) return;
      if (correct >= target.length) {
        box.scrollTop = box.scrollHeight;
        return;
      }
      const top = mark.getBoundingClientRect().top - box.getBoundingClientRect().top;
      scrollWordsTo(box, box.scrollTop + top);
    });
    return () => cancelAnimationFrame(frame);
  }, [correct, target]);
  return (
    <>
      <div
        ref={wordsRef}
        data-challenge-words=""
        aria-hidden
        className="mt-3 max-h-[120px] select-none overflow-y-auto whitespace-pre-wrap break-words rounded-control bg-stone-100 px-3 py-2.5 font-mono text-sm leading-relaxed text-stone-900 [scrollbar-gutter:stable] [transform:translateZ(0)]"
      >
        <span className="mail-typed-right">{target.slice(0, correct)}</span>
        {/* Where the typing has got to: what the box keeps in view. */}
        <span ref={markRef} />
        {wrongAt >= 0 ? (
          <>
            {/* As Blocker marks it. A space has no ink, so a wrong space
                gets a box wide enough to see. */}
            <span
              className={cn(
                "mail-typed-wrong",
                /\s/.test(target.charAt(correct) || " ") && "mail-typed-wrong-space"
              )}
            >
              {target.charAt(correct) || " "}
            </span>
            {target.slice(correct + 1)}
          </>
        ) : (
          target.slice(correct)
        )}
      </div>
      <textarea
        ref={inputRef}
        autoFocus
        rows={rows}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        aria-label={label}
        placeholder={t("unpausePlaceholder")}
        value={typed}
        onChange={(e) => onTyped(tidyTyped(e.target.value))}
        onPaste={(e) => e.preventDefault()}
        onDrop={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          onEnter();
        }}
        className="mt-3 w-full resize-none rounded-control border border-stone-300 bg-white px-3 py-2 font-mono text-sm text-stone-900 outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20"
      />
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-stone-200">
        <div
          className="h-full bg-teal-600 transition-[width]"
          style={{ width: `${target ? Math.round((correct / target.length) * 100) : 0}%` }}
        />
      </div>
    </>
  );
}
