/**
 * Said on the window when what the address fields suggest has changed: a
 * source was synced or switched, or the team's people arrived after the rest.
 * An open field reads its contacts again.
 */
export const CONTACTS_CHANGED_EVENT = "redd-mail-contacts-changed";

export function announceContactsChanged(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(CONTACTS_CHANGED_EVENT));
}
