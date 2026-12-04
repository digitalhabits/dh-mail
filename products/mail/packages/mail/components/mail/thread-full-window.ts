"use client";

/**
 * The thread over the whole window: the thread pane itself, with the same
 * bubbles, day headings and reply bar, and a quiet bar on top in place of
 * the toolbar and the subject.
 *
 * It is not a second drawing of the thread (the Reader with every message),
 * because that reads as another app. The Reader is for one long message.
 * This is for the whole thread.
 *
 * The state outlives one thread pane: the pane is mounted again for each
 * thread, and stepping to a person's next thread (the arrows in the person
 * pill) keeps the full window. When no thread pane is left, after a moment
 * to let the next one mount, the window goes back to its usual view.
 */

import * as React from "react";

let on = false;
let panes = 0;
let offTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (on === next) return;
  carryPlace();
  on = next;
  for (const listener of listeners) listener();
}

/*
  The reading place, carried across the switch.

  The thread is drawn again on each side of it — over the whole window it
  is drawn into the page itself — and at another text size, so it came
  back wherever a freshly drawn thread lands, a screen or two from where
  the reader was (Ulrik, 2026-12-03). The place is kept as the message at
  the top of the view and how far into it, as a share of its height, which
  holds at any text size; the new drawing is scrolled to it.
*/
type Place = { id: string; share: number; at: number };
let carried: Place | null = null;
/** How long the place is held while the new drawing settles (frames grow). */
const HOLD_MS = 1500;

/** The thread being read: over the whole window, or in its pane. */
function readingScroller(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>("[data-thread-full-window] [data-thread-scroller]") ??
    document.querySelector<HTMLElement>(".mail-thread-surface:not(.mail-floating-reply) [data-thread-scroller]")
  );
}

function carryPlace(): void {
  carried = null;
  if (typeof document === "undefined") return;
  const scroller = readingScroller();
  if (!scroller) return;
  const top = scroller.getBoundingClientRect().top;
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = el.getBoundingClientRect();
    if (box.bottom <= top + 1 || box.height <= 0) continue;
    const id = el.dataset.messageId;
    if (id) carried = { id, share: (top - box.top) / box.height, at: Date.now() };
    return;
  }
}

/**
 * Put the newly drawn thread at the place carried across the switch, and
 * keep it there while its frames settle, until the reader moves.
 */
export function useCarriedPlace(shown: boolean): void {
  React.useLayoutEffect(() => {
    const place = carried;
    if (!place || Date.now() - place.at > 2000) return;
    carried = null;
    const scroller = readingScroller();
    if (!scroller) return;
    const selector = `[data-message-id="${place.id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
    const fix = () => {
      const el = scroller.querySelector<HTMLElement>(selector);
      if (!el) return;
      const box = el.getBoundingClientRect();
      const moved = box.top + place.share * box.height - scroller.getBoundingClientRect().top;
      if (Math.abs(moved) > 0.5) scroller.scrollTop += moved;
    };
    fix();
    const observer = new ResizeObserver(fix);
    const column = scroller.querySelector(".mail-thread-column") ?? scroller.firstElementChild;
    if (column) observer.observe(column);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      scroller.removeEventListener("wheel", stop);
      scroller.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop, true);
    };
    const timer = setTimeout(stop, HOLD_MS);
    scroller.addEventListener("wheel", stop, { passive: true });
    scroller.addEventListener("pointerdown", stop);
    window.addEventListener("keydown", stop, true);
    return stop;
  }, [shown]);
}

export function openThreadFullWindow() {
  set(true);
}

export function closeThreadFullWindow() {
  set(false);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => on;

/** True while the thread fills the window. Counts this pane as one shown. */
export function useThreadFullWindow(active: boolean): boolean {
  React.useEffect(() => {
    if (!active) return;
    panes += 1;
    if (offTimer) clearTimeout(offTimer);
    offTimer = null;
    return () => {
      panes -= 1;
      if (panes > 0) return;
      offTimer = setTimeout(() => {
        offTimer = null;
        if (panes === 0) set(false);
      }, 0);
    };
  }, [active]);
  const shown = React.useSyncExternalStore(subscribe, read, () => false);
  return active && shown;
}

/** A dialog, a menu or the Reader over the thread, which has Esc first. */
function somethingOver(): boolean {
  return Boolean(
    document.querySelector(
      '[data-mail-reader], [role="dialog"][data-state="open"], [role="menu"], [role="alertdialog"]'
    )
  );
}

function typingIn(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
}

/**
 * Esc leaves the full window. Not while the composer is open, while
 * something is typed in, or while a dialog, a menu or the Reader is over
 * the thread: Esc is theirs first.
 */
export function useThreadFullWindowEsc(shown: boolean, composerOpen: boolean) {
  React.useEffect(() => {
    if (!shown || composerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (typingIn(e.target) || somethingOver()) return;
      e.preventDefault();
      e.stopPropagation();
      closeThreadFullWindow();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [shown, composerOpen]);
}
