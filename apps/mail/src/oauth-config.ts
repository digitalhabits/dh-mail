/**
 * The OAuth clients for the standalone Mail app.
 *
 * Google needs a client secret and Microsoft does not, which is the one real
 * difference between the two flows here. Both are public clients, and PKCE is
 * what protects both. See the note on the Google secret below.
 *
 * The Google client for the standalone Mail app.
 *
 * **Google requires a client secret here, and it is not a secret.** Google's
 * token endpoint refuses a desktop client without one, whatever PKCE does, and
 * Google's own documentation says the value is not treated as confidential for
 * installed apps. It cannot be: anyone can read it out of the binary.
 *
 * PKCE is what actually protects this flow. The secret is a required field, not
 * a defence. An intercepted authorization code is still worthless without the
 * verifier, which never leaves this process.
 *
 * It comes from the environment so it stays out of the repository. Put it in
 * `apps/mail/.env.local`, which git ignores:
 *
 *     VITE_GOOGLE_CLIENT_SECRET=...
 *
 * It still ships inside the built app. There is no way around that for a
 * desktop client, and no need: see above.
 *
 * The project is `digital-habits-mail` under digitalhabits.org, a client of
 * its own, so the consent screen says Mail.
 * The audience is External and the app is in production, with verification of
 * the restricted scopes under review with Google. Until that is granted, the
 * consent screen carries the unverified-app warning and the app is capped at
 * 100 users; both go when it is verified.
 */

import type { MailProvider } from "@/lib/mail/types";

/**
 * From the environment, like the Microsoft one, and for the same reason: each
 * person who builds this app registers their own.
 *
 * A client id is not a secret, so publishing one costs nothing directly. What
 * it costs is everything attached to it — anyone building from source would
 * sign in against this project's Google client, consuming its quota and
 * carrying its verification status and its reputation. That is not a thing to
 * share by accident.
 */
export const GOOGLE_CLIENT_ID = import.meta.env
  .VITE_GOOGLE_CLIENT_ID as string | undefined;

/**
 * Optional local override for self-hosted builds. Official releases leave this
 * unset and exchange/refresh tokens through GOOGLE_TOKEN_PROXY so zero client
 * secret ships in distributed binaries (ADA DASA 1.2.4).
 */
export const GOOGLE_CLIENT_SECRET = import.meta.env
  .VITE_GOOGLE_CLIENT_SECRET as string | undefined;

export const GOOGLE_AUTH_ENDPOINT =
  "https://accounts.google.com/o/oauth2/v2/auth";

export const GOOGLE_TOKEN_PROXY =
  "https://plan.digitalhabits.org/api/public/mail/google-token";

export const GOOGLE_TOKEN_ENDPOINT =
  (import.meta.env.VITE_GOOGLE_TOKEN_ENDPOINT as string | undefined)?.trim() ||
  (GOOGLE_CLIENT_SECRET ? "https://oauth2.googleapis.com/token" : GOOGLE_TOKEN_PROXY);

/**
 * What the app asks for. The full-mail scope covers every Gmail call the app
 * makes, over IMAP and SMTP and through the API. `settings.basic` is the
 * out-of-office reply, whose write accepts no other scope. `contacts.readonly`
 * feeds the address book contact sources.
 *
 * `gmail.modify` and `gmail.send` are not asked for: the full-mail scope
 * already grants both, and Google's verification review asks why a narrower
 * scope is requested beside one that contains it. Nothing in this app looks
 * for either in the grant — see `fullMailScopeMissing` in connect-mailbox.ts.
 *
 * Every one is restricted or sensitive, which is why the consent screen is
 * verified with Google.
 */
export const GOOGLE_SCOPES = [
  // The full-mail scope: what IMAP needs. The local copy of the mail is
  // read over IMAP, which has no request budget — see docs/mail-local-store.md.
  // A mailbox connected before this scope was asked for must be connected
  // again once; the sync worker says so when it is refused.
  "https://mail.google.com/",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  "https://www.googleapis.com/auth/contacts.readonly",
];

/**
 * Google returns a refresh token only when it is asked, and only the first time
 * unless consent is asked for again. Without one the app would need the browser
 * on every launch.
 */
export const GOOGLE_AUTH_EXTRA = {
  access_type: "offline",
  prompt: "consent",
};

/**
 * The Microsoft client.
 *
 * Registered in Microsoft Entra as a public client under "Mobile and desktop
 * applications", which is the platform that allows a loopback redirect and
 * takes no secret. The token endpoint refuses a secret from such a client, so
 * unlike Google there is nothing here to keep out of the repository — the
 * client id ships in the binary and is meant to.
 *
 * It still comes from the environment, because each person who builds this app
 * registers their own. Put it in `apps/mail/.env.local`:
 *
 *     VITE_MICROSOFT_CLIENT_ID=...
 *
 * Without it the Connect Outlook button stays disabled and says why, rather
 * than opening a browser at an error page.
 */
export const MICROSOFT_CLIENT_ID = import.meta.env
  .VITE_MICROSOFT_CLIENT_ID as string | undefined;

/** "common" accepts personal Outlook.com accounts and work or school ones. */
export const MICROSOFT_AUTH_ENDPOINT =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";

export const MICROSOFT_TOKEN_ENDPOINT =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";

/**
 * What the app asks Microsoft for. Every host of the mail interface asks for
 * the same set, so a mailbox behaves the same on each.
 *
 * `offline_access` is what earns a refresh token. `Mail.ReadWrite` covers
 * reading, archiving, and marking read; `Contacts.Read` feeds the address book.
 */
export const MICROSOFT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "Mail.ReadWrite",
  "Mail.Send",
  "Contacts.Read",
  "MailboxSettings.ReadWrite",
];

/**
 * Microsoft gives a refresh token whenever `offline_access` is in the scopes,
 * so it does not need a consent prompt for one. It asks for consent by itself
 * when a scope is new to the person.
 *
 * "consent" is not sent. In a tenant where people cannot consent for
 * themselves, that prompt stops them even after an admin has approved the
 * app for everyone. "select_account" lets a person with more than one
 * account pick the one to connect.
 *
 * One value only: "select_account consent" is refused with AADSTS90023.
 */
export const MICROSOFT_AUTH_EXTRA = {
  prompt: "select_account",
};

/**
 * Why a provider cannot be connected, or null when it can.
 *
 * The interface reads this to disable the connect button, which is better than
 * letting someone sign in and fail at the exchange.
 */
export function connectConfigError(
  provider: MailProvider
): string | null {
  // Exchange signs in with a password in the app, not with OAuth.
  if (provider === "exchange") return null;
  if (provider === "gmail") {
    return GOOGLE_CLIENT_ID
      ? null
      : "VITE_GOOGLE_CLIENT_ID is not set in apps/mail/.env.local";
  }
  return MICROSOFT_CLIENT_ID
    ? null
    : "VITE_MICROSOFT_CLIENT_ID is not set in apps/mail/.env.local";
}
