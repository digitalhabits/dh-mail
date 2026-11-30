/**
 * Client-safe RFC 5322 Message-ID helpers.
 *
 * Generated once when the user presses Send so every retry carries the exact
 * same Message-ID, allowing exact deduplication of optimistic bubbles and
 * server-side Sent checks before retrying after a dropped connection.
 */

export function newRfcMessageId(account: string): string {
  const domain = account.split("@")[1]?.trim().toLowerCase() || "mail.invalid";
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return `<${Date.now().toString(36)}.${random}@${domain}>`;
}

/** Normalize RFC 822 Message-ID for dedup and Sent matching. */
export function normalizeRfcMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.replace(/^<|>$/g, "");
}
