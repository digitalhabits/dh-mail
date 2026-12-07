import { isOwnPersonalAddress, normalizeEmail } from "@/lib/own-addresses";

/**
 * Photographs shown instead of hashed initials, for people the host knows.
 *
 * A registry rather than a list, for the same reason the addresses are: this
 * held one team's photographs until August 2026, so a build for anyone else
 * carried two strangers' faces and used neither.
 *
 * Empty unless a host fills it. The mail interface then falls back to initials,
 * which is what it does for everyone else anyway.
 */

let byAddress = new Map<string, string>();
let ownAvatar: string | undefined;
const listeners = new Set<() => void>();
let notifyQueued = false;

function scheduleNotify(): void {
  if (notifyQueued || listeners.size === 0) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    for (const listener of listeners) listener();
  });
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

/**
 * Subscribe to avatar registry updates (for `React.useSyncExternalStore`).
 * Returns an unsubscribe function.
 */
export function subscribeMailAvatars(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Tell mail whose face to show.
 *
 * `own` is used for every one of the reader's own mailboxes, so a person with
 * five addresses supplies one photograph rather than five entries.
 */
export function setMailAvatars(input: {
  byAddress?: Record<string, string>;
  own?: string;
}): void {
  let changed = false;
  if (input.byAddress) {
    const next = new Map(
      Object.entries(input.byAddress).map(([email, src]) => [
        normalizeEmail(email),
        src,
      ])
    );
    if (!mapsEqual(byAddress, next)) {
      byAddress = next;
      changed = true;
    }
  }
  if ("own" in input && ownAvatar !== input.own) {
    ownAvatar = input.own;
    changed = true;
  }
  if (changed) scheduleNotify();
}

/** Photo for a sender email, or undefined to fall back to initials/logo. */
export function teamAvatarSrc(email: string): string | undefined {
  if (!email) return undefined;
  if (ownAvatar && isOwnPersonalAddress(email)) return ownAvatar;
  return byAddress.get(normalizeEmail(email));
}
