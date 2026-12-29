use tauri::webview::PageLoadEvent;
use tauri::Manager;

#[cfg(target_os = "macos")]
mod menu;
// Diagnostics: the page's events into the log, and the report saved.
mod diagnostics;

// The native side of mail lives in the shared crate; see products/mail/crates.
#[cfg(target_os = "macos")]
use mail_native::{contacts, dragout, magnify, printing};
use mail_native::{downloads, oauth};

/// Write an .ics invite to a temp file and open it with the OS calendar app.
#[tauri::command]
fn open_calendar_invite(
  app: tauri::AppHandle,
  filename: String,
  content: String,
) -> Result<(), String> {
  let mut safe = filename
    .trim()
    .chars()
    .map(|c| {
      if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
        c
      } else {
        '_'
      }
    })
    .collect::<String>();
  if safe.is_empty() {
    safe = "invite.ics".into();
  }
  if !safe.to_ascii_lowercase().ends_with(".ics") {
    safe.push_str(".ics");
  }
  // A folder of our own, so the sweep below reaches no other app's files.
  // The calendar opens the invite by path, so the file stays until a later
  // launch clears it; nothing deleted it before, and a year of invites named
  // after their meetings stayed in the temporary folder.
  let dir = std::env::temp_dir().join("digital-habits-mail-invites");
  std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't write invite: {e}"))?;
  mail_native::downloads::sweep_older_than(&dir, std::time::Duration::from_secs(24 * 60 * 60));
  let path = dir.join(safe);
  std::fs::write(&path, content.as_bytes())
    .map_err(|e| format!("Couldn't write invite: {e}"))?;

  // A phone has no shell to hand the file to. The opener plugin asks the
  // system for whatever opens an .ics there — Calendar, or a picker.
  #[cfg(any(target_os = "ios", target_os = "android"))]
  {
    use tauri_plugin_opener::OpenerExt;
    return app
      .opener()
      .open_path(path.to_string_lossy(), None::<&str>)
      .map_err(|e| format!("Couldn't open invite: {e}"));
  }
  #[cfg(not(any(target_os = "ios", target_os = "android")))]
  {
    let _ = &app;
    let status = {
      #[cfg(target_os = "macos")]
      {
        std::process::Command::new("open").arg(&path).status()
      }
      #[cfg(target_os = "windows")]
      {
        std::process::Command::new("cmd")
          .args(["/C", "start", "", &path.to_string_lossy()])
          .status()
      }
      #[cfg(not(any(target_os = "macos", target_os = "windows")))]
      {
        std::process::Command::new("xdg-open").arg(&path).status()
      }
    };
    match status {
      Ok(s) if s.success() => Ok(()),
      Ok(s) => Err(format!("open exited with {s}")),
      Err(e) => Err(format!("Couldn't open invite: {e}")),
    }
  }
}


fn splash_overlay_js() -> String {
  let logo = include_str!("../splash/logo.b64");
  let inner_html = format!(
    r#"<style>
#dh-mail-splash{{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:var(--dh-splash-bg,#faf8f5);font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;transition:opacity .25s ease;-webkit-app-region:drag}}
#dh-mail-splash,#dh-mail-splash *{{-webkit-app-region:drag}}
#dh-mail-splash .stack{{display:flex;flex-direction:column;align-items:center;gap:1.5rem}}
#dh-mail-splash img{{width:88px;height:88px;border-radius:22px;box-shadow:0 10px 30px var(--dh-splash-shadow,rgba(28,25,23,.12))}}
#dh-mail-splash .spinner{{width:28px;height:28px;border-radius:999px;border:2.5px solid var(--dh-splash-track,rgba(28,25,23,.12));border-top-color:#2a9d8f;animation:dh-spin .75s linear infinite}}
#dh-mail-splash .label{{margin:0;font-size:13px;letter-spacing:.02em;color:var(--dh-splash-fg,rgba(28,25,23,.65))}}
@keyframes dh-spin{{to{{transform:rotate(360deg)}}}}
</style>
<div class="stack" data-tauri-drag-region>
  <img src="data:image/png;base64,{logo}" alt="" width="88" height="88" data-tauri-drag-region/>
  <div class="spinner" aria-hidden="true" data-tauri-drag-region></div>
  <p class="label" data-tauri-drag-region>Opening Digital Habits: Mail…</p>
</div>"#,
    logo = logo
  );
  let html_json = serde_json::to_string(&inner_html).unwrap_or_else(|_| "''".into());
  format!(
    r#"(function () {{
  if (document.getElementById('dh-mail-splash')) return;
  var root = document.documentElement;
  /*
    System counts as dark when the system is dark.

    The stored value is what the reader picked, and what most of them pick
    is nothing: "System" is the default, and it is written as `system` or
    not written at all. Testing only for `dark` therefore gave a cream
    splash to every reader on a dark Mac who had never opened Settings —
    which is nearly all of them.
  */
  var dark = false;
  try {{
    var picked = localStorage.getItem('redd-plan-mail-color-mode');
    dark =
      picked === 'dark' ||
      ((!picked || picked === 'system') &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
  }} catch (_) {{}}
  var host = document.createElement('div');
  host.id = 'dh-mail-splash';
  host.setAttribute('data-tauri-drag-region', '');
  if (dark) {{
    // The chrome the app opens into, so the splash does not hand over to a
    // different shade of navy.
    host.style.setProperty('--dh-splash-bg', '#1a2735');
    host.style.setProperty('--dh-splash-fg', 'rgba(255,255,255,.7)');
    host.style.setProperty('--dh-splash-track', 'rgba(255,255,255,.2)');
    host.style.setProperty('--dh-splash-shadow', 'rgba(0,0,0,.28)');
  }}
  host.innerHTML = {html_json};
  (document.body || root).appendChild(host);
  if (!document.body) {{
    document.addEventListener('DOMContentLoaded', function () {{
      if (host.parentNode !== document.body && document.body) {{
        document.body.appendChild(host);
      }}
    }});
  }}
}})();"#
  )
}

fn splash_hide_js() -> &'static str {
  r#"(function () {
  setTimeout(function () {
    var host = document.getElementById('dh-mail-splash');
    if (!host) return;
    host.style.opacity = '0';
    setTimeout(function () {
      if (host.parentNode) host.parentNode.removeChild(host);
    }, 260);
  }, 180);
})();"#
}

/// Open an http(s) link in the system browser.
///
/// Links inside a sandboxed email iframe cannot open themselves: Tauri does not
/// honor target=_blank from an iframe document, so the page asks for this.
#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
  if !(url.starts_with("https://") || url.starts_with("http://")) {
    return Err("only http and https links open externally".into());
  }
  tauri_plugin_opener::OpenerExt::opener(&app)
    .open_url(url, None::<&str>)
    .map_err(|e| e.to_string())
}

/// The commands every platform carries, plus whatever a platform adds.
///
/// Two hand-kept lists would drift. Printing and the Mac address book are
/// AppKit, so they exist on macOS and nowhere else; the page is written to
/// expect that. `invoke` on a command the shell does not carry rejects, and
/// the mail package answers a rejection by falling back — an iframe prints,
/// and the contact source reports itself unavailable. See
/// `lib/native-shell.ts` and `components/mail/print-mail.ts`.
macro_rules! mail_commands {
  ($($platform:path),* $(,)?) => {
    tauri::generate_handler![
      open_calendar_invite,
      diagnostics::mail_diag_log,
      diagnostics::mail_diagnostics_log,
      diagnostics::mail_diagnostics_save,
      diagnostics::mail_diagnostics_last_crash,
      mail_native::backdrop::set_window_backdrop,
      // The installed fonts, for the composer's font list.
      mail_native::fonts::list_system_fonts,
      mail_native::popout::open_chat_popout,
      mail_native::popout::resize_chat_popout,
      mail_native::popout::close_chat_popout,
      mail_native::popout::chat_popout_open,
      mail_native::popout::focus_chat_popout,
      mail_native::popout::hand_back_chat_popout,
      mail_native::popout::open_mail_reader_window,
      mail_native::popout::close_mail_reader_window,
      mail_native::popout::notify_mail_sent,
      mail_native::popout::notify_mail_send_handover,
      mail_native::popout::notify_mail_changed,
      mail_native::popout::notify_mail_forward,
      mail_native::popout::notify_mail_edit_as_new,
      // A message another app left, for the page to take on load.
      mail_native::popout::take_mail_compose_seed,
      // Drafts another program on this computer left (drafts_inbox.rs).
      // Team build only: keeps the public app free of file-drop IPC folders.
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::take_drafts_inbox,
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::reject_drafts_inbox,
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::drafts_inbox_path,
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::note_drafts_inbox,
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::show_main_window,
      mail_native::commands::mail_store_call,
      mail_native::pending::set_pending_mail_writes,
      mail_native::commands::mail_import_snapshot,
      mail_native::commands::oauth_bind,
      mail_native::commands::oauth_await_redirect,
      mail_native::commands::oauth_cancel,
      mail_native::sync::mail_sync_configure,
      mail_native::sync::mail_sync_start,
      mail_native::sync::mail_sync_stop,
      mail_native::sync::mail_sync_wake,
      mail_native::sync::mail_check_gmail_app_password,
      mail_native::sync::mail_sync_running,
      mail_native::sync::mail_sync_fetch_bodies,
      mail_native::sync::mail_sync_fetch_part,
      mail_native::sync::mail_sync_fetch_source,
      mail_native::older_search::mail_sync_search_older,
      mail_native::older_search::mail_sync_search_older_cancel,
      mail_native::sync::mail_sync_action,
      mail_native::sync::mail_sync_send,
      mail_native::sync::mail_sync_outbox,
      mail_native::sync::mail_sync_outbox_words,
      mail_native::sync::mail_sync_outbox_attachments,
      mail_native::sync::mail_sync_outbox_cancel,
      mail_native::sync::mail_sync_outbox_send_now,
      mail_native::sync::mail_outbox_list,
      mail_native::sync::mail_outbox_take_due,
      mail_native::sync::mail_outbox_record_sent,
      mail_native::sync::mail_outbox_unreachable,
      mail_native::sync::mail_outbox_clear_unconfirmed,
      mail_native::sync::mail_outbox_failed,
      // Send later from a server draft (docs/mail-send-later.md).
      mail_native::scheduled_sends::mail_scheduled_add,
      mail_native::scheduled_sends::mail_scheduled_list,
      mail_native::scheduled_sends::mail_scheduled_take_due,
      mail_native::scheduled_sends::mail_scheduled_done,
      mail_native::scheduled_sends::mail_scheduled_failed,
      mail_native::scheduled_sends::mail_scheduled_cancel,
      mail_native::scheduled_sends::mail_scheduled_send_now,
      mail_native::scheduled_sends::mail_scheduled_reschedule,
      // Exchange on-prem over EWS. Internal flavor only, by the feature.
      #[cfg(feature = "exchange")]
      mail_native::ews::commands::mail_ews_connect,
      #[cfg(feature = "exchange")]
      mail_native::ews::commands::mail_ews_call,
      #[cfg(feature = "exchange")]
      mail_native::ews::commands::mail_ews_inbox,
      #[cfg(feature = "exchange")]
      mail_native::ews::commands::mail_ews_disconnect,
      #[cfg(feature = "exchange")]
      mail_native::ews::commands::mail_ews_ready,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_sync_hierarchy,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_sync_items,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_newest_items,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_fetch_bodies,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_fetch_part,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_folder_counts,
      #[cfg(feature = "exchange")]
      mail_native::ews_write::commands::mail_ews_set_read,
      #[cfg(feature = "exchange")]
      mail_native::ews_write::commands::mail_ews_set_flag,
      #[cfg(feature = "exchange")]
      mail_native::ews_write::commands::mail_ews_move,
      #[cfg(feature = "exchange")]
      mail_native::ews_write::commands::mail_ews_copy,
      #[cfg(feature = "exchange")]
      mail_native::ews_write::commands::mail_ews_delete_forever,
      mail_native::ews_folder_edits::commands::mail_ews_create_folder,
      mail_native::ews_folder_edits::commands::mail_ews_rename_folder,
      mail_native::ews_folder_edits::commands::mail_ews_move_folder,
      #[cfg(feature = "exchange")]
      mail_native::ews_send::commands::mail_ews_send,
      #[cfg(feature = "exchange")]
      mail_native::ews_send::commands::mail_ews_find_sent_by_message_id,
      #[cfg(feature = "exchange")]
      mail_native::ews_send::commands::mail_ews_save_draft,
      #[cfg(feature = "exchange")]
      mail_native::ews_send::commands::mail_ews_delete_draft,
      #[cfg(feature = "exchange")]
      mail_native::ews_bodies::commands::mail_ews_fetch_missing_bodies,
      #[cfg(feature = "exchange")]
      mail_native::ews_read::commands::mail_ews_fetch_source,
      #[cfg(feature = "exchange")]
      mail_native::ews_oof::commands::mail_ews_get_auto_reply,
      #[cfg(feature = "exchange")]
      mail_native::ews_oof::commands::mail_ews_set_auto_reply,
      #[cfg(feature = "exchange")]
      mail_native::ews_later::commands::mail_ews_held,
      #[cfg(feature = "exchange")]
      mail_native::ews_later::commands::mail_ews_cancel_held,
      #[cfg(feature = "exchange")]
      mail_native::ews_later::commands::mail_ews_send_held_now,
      #[cfg(feature = "exchange")]
      mail_native::ews_later::commands::mail_ews_send_draft,
      #[cfg(feature = "exchange")]
      mail_native::ews_directory::commands::mail_ews_resolve_names,
      mail_native::ews_directory::commands::mail_ews_own_addresses,
      #[cfg(feature = "exchange")]
      mail_native::ews_autodiscover::commands::mail_ews_autodiscover,
      open_external_url,
      downloads::save_attachment,
      downloads::download_places,
      #[cfg(feature = "team")]
      mail_native::handover::activate_outlook,
      #[cfg(feature = "team")]
      mail_native::handover::open_outlook_compose,
      #[cfg(feature = "team")]
      mail_native::handover::arrange_outlook_handover,
      #[cfg(feature = "team")]
      mail_native::handover::outlook_draft,
      oauth::oauth_token_request,
      #[cfg(any(feature = "team-updater", feature = "public-updater"))]
      mail_native::team_update::team_update_status,
      #[cfg(any(feature = "team-updater", feature = "public-updater"))]
      mail_native::team_update::team_update_install,
      $($platform),*
    ]
  };
}

// A build with the `team` feature adds commands of its own, in team.rs,
// which only that build's source has. Every other build adds none.
#[cfg(feature = "team")]
#[macro_use]
mod team;
#[cfg(not(feature = "team"))]
macro_rules! team_commands {
  ($($platform:path),* $(,)?) => {
    mail_commands![$($platform),*]
  };
}

/// The longest a closing window or a quitting app waits for its writes.
/// Where the public app's direct downloads ask for a newer version: the
/// manifest in the newest published release of the public repository. The
/// Build workflow writes it into the draft; a draft is not "latest", so an
/// update reaches nobody until a person publishes the release.
#[cfg(all(feature = "public-updater", not(feature = "team-updater")))]
const PUBLIC_UPDATE_MANIFEST: &str =
  "https://github.com/digitalhabits/dh-mail/releases/latest/download/latest.json";

const WRITE_DRAIN_CAP_MS: u64 = 8000;
/// Longer for a message that is leaving: cut off in the middle, nobody can
/// tell if it went.
const SEND_DRAIN_CAP_MS: u64 = 20_000;
/// Tells the pages to send now what still counts down to its send.
const CLOSING_EVENT: &str = "mail-app-closing";
/// Set by the drain thread, so its own exit is not prevented again.
static EXIT_AFTER_DRAIN: std::sync::atomic::AtomicBool =
  std::sync::atomic::AtomicBool::new(false);

/// Quit or close while this computer has messages to send later: ask first
/// (docs/mail-send-later.md, 4.6). Closing the main window quits, on the
/// Mac and on Windows, so both come here. True when the exit must wait for
/// the answer; "Quit Anyway" then exits again with the question answered.
mod quit_guard {
  use std::sync::atomic::{AtomicBool, Ordering};

  use tauri::Manager as _;
  use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

  static ANSWERED: AtomicBool = AtomicBool::new(false);
  static ASKING: AtomicBool = AtomicBool::new(false);

  pub fn must_ask(app: &tauri::AppHandle) -> bool {
    if ANSWERED.load(Ordering::SeqCst) {
      return false;
    }
    if ASKING.load(Ordering::SeqCst) {
      return true;
    }
    let Some(db) = app.try_state::<mail_native::db::MailDb>() else {
      return false;
    };
    let Ok(Some(text)) = mail_native::scheduled_sends::quit_question_now(&db) else {
      return false;
    };
    ASKING.store(true, Ordering::SeqCst);
    let quit_app = app.clone();
    app
      .dialog()
      .message(text)
      .title("Quit while messages are scheduled?")
      .kind(MessageDialogKind::Warning)
      .buttons(MessageDialogButtons::OkCancelCustom("Quit Anyway".into(), "Cancel".into()))
      .show(move |quit| {
        ASKING.store(false, Ordering::SeqCst);
        if quit {
          ANSWERED.store(true, Ordering::SeqCst);
          quit_app.exit(0);
        }
      });
    true
  }
}

/// Sends every click on a link to the web to the reader's browser.
///
/// Two kinds of link. A new-window link (`target="_blank"`) is caught first,
/// before the page's own handlers, because the web view has no new window to
/// give it. Any other link to the web is caught last, after the page's own
/// handlers, so a link the page already opened is not opened twice. The links
/// in a PDF are of that second kind: without this, a click on one loaded the
/// web page into the Mail window itself, and there was no way back.
const EXTERNAL_LINKS_JS: &str = r#"(() => {
  if (window.__dhExternalLinksHooked) return;
  window.__dhExternalLinksHooked = true;
  const webLink = (event) => {
    const el = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!el || !/^https?:/i.test(el.href)) return null;
    return el;
  };
  const openOutside = (event, el) => {
    const invoke =
      (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
      (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
    if (!invoke) return;
    event.preventDefault();
    invoke('plugin:opener|open_url', { url: el.href });
  };
  document.addEventListener('click', (event) => {
    const el = webLink(event);
    if (el && el.target === '_blank') openOutside(event, el);
  }, true);
  window.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    const el = webLink(event);
    if (!el || el.target === '_blank') return;
    let sameOrigin = false;
    try { sameOrigin = new URL(el.href).origin === window.location.origin; } catch (_) {}
    if (!sameOrigin) openOutside(event, el);
  });
})();"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavDecision {
  /// The app's own document or a local frame (tauri://, localhost, about:, blob:, data:, dhmail://, dhprint://).
  Allow,
  /// An external http(s) URL: open in the user's default browser and stop webview navigation.
  OpenExternal,
  /// Any other scheme: block navigation inside Mail's webview.
  Block,
}

fn classify_webview_navigation(url: &tauri::Url) -> NavDecision {
  match url.scheme() {
    "tauri" | "dhmail" | "dhprint" | "ipc" | "about" | "blob" | "data" => NavDecision::Allow,
    "http" | "https" => {
      let host = url.host_str().unwrap_or("");
      if matches!(
        host,
        "tauri.localhost" | "dhmail.localhost" | "ipc.localhost" | "localhost" | "127.0.0.1" | "[::1]"
      ) {
        NavDecision::Allow
      } else {
        NavDecision::OpenExternal
      }
    }
    _ => NavDecision::Block,
  }
}

/// Native navigation guard for every Mail webview.
///
/// Catches any external http(s) navigation that bypasses JS click hooks (for
/// example, a link clicked inside a fallback native PDF iframe or a keyboard
/// navigation) and opens it in the user's default browser instead of replacing
/// Mail's window.
fn external_nav_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
  tauri::plugin::Builder::new("mail-external-nav")
    .on_navigation(|webview, url| match classify_webview_navigation(url) {
      NavDecision::Allow => true,
      NavDecision::OpenExternal => {
        let _ = tauri_plugin_opener::OpenerExt::opener(webview.app_handle())
          .open_url(url.as_str(), None::<&str>);
        false
      }
      NavDecision::Block => false,
    })
    .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let builder = tauri::Builder::default()
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(external_nav_guard());
  // The chat popout is a non-activating panel, so clicking it does not take
  // the front from a slideshow behind it. mail-native reclasses the window;
  // this is the plugin that lets it.
  #[cfg(target_os = "macos")]
  let builder = builder.plugin(tauri_nspanel::init());
  // Remote images (dhmail://) and, on macOS, the print document (dhprint://).
  // See the mail-native crate.
  let builder = mail_native::register_schemes(builder);

  #[cfg(target_os = "macos")]
  let builder = builder.invoke_handler(team_commands![
    printing::print_document,
    mail_native::clipboard::read_clipboard_text,
    dragout::stage_attachment_for_drag,
    dragout::drag_files,
    contacts::mac_contacts_authorization,
    contacts::mac_contacts_request_access,
    contacts::mac_contacts_list,
    contacts::open_contacts_privacy_settings,
  ]);
  #[cfg(not(target_os = "macos"))]
  let builder = builder.invoke_handler(team_commands![]);

  builder
    /*
      A window that owes the mailbox writes is not closed on the first ask.

      The trash and archive requests run in the webview, so the red button
      pressed right after a delete killed the request mid-flight: the app
      had said "moved to Trash" and the mailbox was never told. The page
      counts its in-flight writes (see pending.rs); a close with any still
      out is prevented, and the window is destroyed as soon as they drain —
      or after eight seconds, so a dead network cannot hold the window
      hostage.
    */
    .on_window_event(|window, event| match event {
      tauri::WindowEvent::CloseRequested { api, .. } => {
        // The main window is the app: closing it quits, as on Windows.
        // The exit drains the writes first, below. Left to itself the
        // window went and a chat popout kept the app running with nothing
        // on screen. A popout closing drains its own writes and no more.
        // Except while a reply is popped out: then the main window is
        // hidden and the reply stays. When
        // the last reply window closes, the main window comes back.
        if window.label() == "main" {
          use tauri::Manager as _;
          api.prevent_close();
          if mail_native::popout::reply_window_showing(window.app_handle(), None) {
            let _ = window.hide();
            return;
          }
          if quit_guard::must_ask(window.app_handle()) {
            return;
          }
          window.app_handle().exit(0);
          return;
        }
        if mail_native::pending::pending_for(window.label()) > 0 {
          api.prevent_close();
          let window = window.clone();
          {
            use tauri::Emitter as _;
            let _ = window.emit_to(window.label(), CLOSING_EVENT, ());
          }
          std::thread::spawn(move || {
            let start = std::time::Instant::now();
            while mail_native::pending::pending_for(window.label()) > 0
              && start.elapsed() < std::time::Duration::from_millis(WRITE_DRAIN_CAP_MS)
            {
              std::thread::sleep(std::time::Duration::from_millis(100));
            }
            mail_native::pending::forget_window(window.label());
            let _ = window.destroy();
          });
        }
      }
      tauri::WindowEvent::Destroyed => {
        mail_native::pending::forget_window(window.label());
        if mail_native::popout::is_reply_window(window.label()) {
          use tauri::Manager as _;
          mail_native::popout::show_main_after_last_reply(window.app_handle(), window.label());
        }
      }
      // Another app brings Mail forward when it has left a message (team build only).
      // See mail_native::handoff.
      #[cfg(feature = "team")]
      tauri::WindowEvent::Focused(true) if window.label() == "main" => {
        use tauri::Manager as _;
        mail_native::handoff::deliver_waiting(window.app_handle());
      }
      _ => {}
    })
    .setup(|app| {
      // First, so the window is never seen in the config's cream on a dark
      // theme. See mail_native::backdrop.
      mail_native::backdrop::restore(app.handle());
      // Info in every build. A debug build keeps no more than a release one,
      // so nothing a reader runs writes more about them to disk.
      app.handle().plugin(
        tauri_plugin_log::Builder::default()
          .level(log::LevelFilter::Info)
          // Held to about 5 MB on disk: four files of 1.25 MB, the oldest
          // dropped. Enough days for a diagnostics report, never a log
          // that grows without end on somebody's Mac.
          .max_file_size(1_250_000)
          // The computer's own time, as the page's diagnostics lines
          // write theirs: a log in UTC beside "until 00:00" in local time
          // is an hour out in Denmark, in a bug about times.
          .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
          .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
          .build(),
      )?;
      // After the log, so a panic from here on is written down.
      diagnostics::install_crash_log(app.handle());
      #[cfg(target_os = "macos")]
      magnify::install(app.handle().clone());

      // "Paste without Formatting" in the right-click menu, under Paste.
      // On the web view's class, so every mail window has it.
      #[cfg(target_os = "macos")]
      if let Some(window) = app.get_webview_window("main") {
        let handle = app.handle().clone();
        if let Err(err) = window.with_webview(move |webview| {
          mail_native::paste_plain_menu::install(&handle, webview.inner());
        }) {
          log::warn!("paste-plain menu: {err}");
        }
      }

      // Report an issue / Contact us / Who we are, under Help.
      #[cfg(target_os = "macos")]
      if let Err(err) = menu::install(app) {
        log::warn!("menu: {err}");
      }

      // The local store. A failure here leaves the app unable to remember
      // anything, so it stops rather than run with no store at all.
      let data_dir = app.path().app_data_dir().map_err(|e| {
        log::error!("no app data directory: {e}");
        e
      })?;
      mail_native::setup_store(app.handle(), data_dir)
        .map_err(std::io::Error::other)?;

      // A message another app left before Mail was running (team build only).
      #[cfg(feature = "team")]
      mail_native::handoff::deliver_waiting(app.handle());
      // Drafts another program leaves (team build only; drafts_inbox.rs).
      #[cfg(feature = "team")]
      mail_native::drafts_inbox::start_watch(app.handle().clone());

      // New versions, for a team build.
      #[cfg(feature = "team-updater")]
      mail_native::team_update::start(app.handle(), "mail-internal");
      // New versions, from the public releases. The public app's direct
      // downloads only, never a store package.
      #[cfg(all(feature = "public-updater", not(feature = "team-updater")))]
      mail_native::team_update::start_public(app.handle(), PUBLIC_UPDATE_MANIFEST);

      Ok(())
    })
    .on_page_load(|window, payload| {
      let url = payload.url().to_string();

      // A chat popout is a small transparent window. No splash there.
      let is_popout = url.contains("popout=1");

      // Nor over the print document. That page is not something a reader
      // waits in front of — it is the page whose pixels become paper, and the
      // splash was landing on it: a single message printed the splash instead
      // of the message, and a thread came out blank behind it.
      //
      // Only macOS has such a page. Elsewhere the print document is an iframe
      // inside the app's own window, which never loads a page of its own.
      #[cfg(target_os = "macos")]
      let is_print = url.starts_with(&format!("{}://", printing::SCHEME));
      #[cfg(not(target_os = "macos"))]
      let is_print = false;
      let is_chrome = is_popout || is_print;

      match payload.event() {
        PageLoadEvent::Started => {
          if !is_chrome {
            let _ = window.eval(splash_overlay_js());
          }
        }
        PageLoadEvent::Finished => {
          if !is_chrome {
            let _ = window.eval(splash_hide_js());
          }
          // Links to the web open in the reader's browser, never in Mail's
          // own window: a page loaded there has no way back to the mail.
          let _ = window.eval(EXTERNAL_LINKS_JS);
        }
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|_app, _event| {
      // A normal quit takes the "running" marker away (diagnostics.rs).
      if let tauri::RunEvent::Exit = &_event {
        diagnostics::mark_clean_exit(_app);
      }
      // A click on the Dock icon: the main window comes back when it was
      // closed with a reply popped out.
      #[cfg(target_os = "macos")]
      if let tauri::RunEvent::Reopen { .. } = &_event {
        use tauri::Manager as _;
        if let Some(main_window) = _app.get_webview_window("main") {
          let _ = main_window.show();
          let _ = main_window.set_focus();
        }
      }
      // A downloaded update nobody clicked goes in on the way out, after
      // the writes below have drained. Builds with an updater only.
      #[cfg(any(feature = "team-updater", feature = "public-updater"))]
      if let tauri::RunEvent::Exit = &_event {
        mail_native::team_update::install_on_exit(_app);
      }
      // Quit (⌘Q) skips the windows' own close events, so the same wait
      // happens here: the exit is prevented once, the writes drain, and
      // the drain thread asks again with the flag set.
      // Messages this computer sends later: ask before they are left
      // behind. Not on a restart for an update, which comes straight back.
      if let tauri::RunEvent::ExitRequested { api, code, .. } = &_event {
        if *code != Some(tauri::RESTART_EXIT_CODE) && quit_guard::must_ask(_app) {
          api.prevent_exit();
          return;
        }
      }
      if let tauri::RunEvent::ExitRequested { api, .. } = &_event {
        if !EXIT_AFTER_DRAIN.load(std::sync::atomic::Ordering::SeqCst)
          && (mail_native::pending::pending_total() > 0 || mail_native::pending::sends_leaving(_app))
        {
          api.prevent_exit();
          let app = _app.clone();
          {
            use tauri::Emitter as _;
            let _ = app.emit(CLOSING_EVENT, ());
          }
          std::thread::spawn(move || {
            let start = std::time::Instant::now();
            while mail_native::pending::pending_total() > 0
              && start.elapsed() < std::time::Duration::from_millis(WRITE_DRAIN_CAP_MS)
            {
              std::thread::sleep(std::time::Duration::from_millis(100));
            }
            // The page's part is done: the message is in the outbox. Now the
            // worker sends it.
            while mail_native::pending::sends_leaving(&app) && start.elapsed() < std::time::Duration::from_millis(SEND_DRAIN_CAP_MS) {
              std::thread::sleep(std::time::Duration::from_millis(100));
            }
            EXIT_AFTER_DRAIN.store(true, std::sync::atomic::Ordering::SeqCst);
            app.exit(0);
          });
        }
      }
    });
}

#[cfg(test)]
mod external_nav_tests {
  use super::{classify_webview_navigation, NavDecision};

  fn check(raw: &str) -> NavDecision {
    let url = tauri::Url::parse(raw).expect("valid test url");
    classify_webview_navigation(&url)
  }

  #[test]
  fn allows_app_and_local_frames() {
    assert_eq!(check("tauri://localhost/index.html"), NavDecision::Allow);
    assert_eq!(check("http://tauri.localhost/index.html"), NavDecision::Allow);
    assert_eq!(check("https://tauri.localhost/index.html"), NavDecision::Allow);
    assert_eq!(check("http://localhost:3473/"), NavDecision::Allow);
    assert_eq!(check("http://127.0.0.1:3473/"), NavDecision::Allow);
    assert_eq!(check("http://[::1]:3473/"), NavDecision::Allow);
    assert_eq!(check("dhmail://localhost/img"), NavDecision::Allow);
    assert_eq!(check("dhprint://localhost/doc"), NavDecision::Allow);
    assert_eq!(check("about:blank"), NavDecision::Allow);
    assert_eq!(check("about:srcdoc"), NavDecision::Allow);
    assert_eq!(check("blob:tauri://localhost/1234"), NavDecision::Allow);
    assert_eq!(check("data:application/pdf;base64,JVBERi0="), NavDecision::Allow);
  }

  #[test]
  fn opens_external_web_links_outside() {
    assert_eq!(check("https://events.example.org/register"), NavDecision::OpenExternal);
    assert_eq!(check("http://notes.example.com/agenda"), NavDecision::OpenExternal);
  }

  #[test]
  fn blocks_other_schemes_inside_webview() {
    assert_eq!(check("file:///etc/hosts"), NavDecision::Block);
    assert_eq!(check("javascript:alert(1)"), NavDecision::Block);
  }
}


