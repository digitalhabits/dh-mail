//! The sync worker: one thread per Gmail mailbox, filling the local copy
//! over IMAP and keeping it current.
//!
//! Four phases, per docs/mail-local-store.md. `full` reads every message's
//! headers from All Mail once, newest first, in batches, and records how
//! far it got so a restart continues. `live` waits in IDLE for the server
//! to speak, then reads what is new above the highest UID and what changed
//! since the highest modseq. `expired` is a changed UIDVALIDITY: the rows go,
//! the bodies stay, and `full` runs again. `paused` is a refusal the worker
//! cannot fix — a token that needs the reader — and a back-off before the
//! next try.
//!
//! The worker holds the app handle and reads the store and the OAuth config
//! from Tauri state, the way the pane watchdog does. Rust refreshes the
//! access token itself, with the client id the interface hands over once at
//! start, so the copy stays current with the pane closed.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::actions::{flush_actions, Folders};
use crate::smtp::SmtpError;
use crate::{db::MailDb, lock::LockExt};
use crate::imap::{self, Client, Credential, Fetched, Item};
use crate::messages::{Address, MessageRow, SyncState, DRAFT, IMPORTANT, INBOX, SENT, SPAM, STARRED, TRASH};

mod flush;
mod rows;

#[cfg(test)]
mod tests;

use flush::flush_outbox;
use rows::fetch_items;
pub use rows::{is_draft_by, labels_from, map_label};
pub(crate) use rows::row_from;

/// Emitted with the sync state as JSON whenever it changes.
pub const STATE_EVENT: &str = "mail-sync-state";
/// Emitted with `{ account }` when rows changed and the list should look again.
pub const CHANGED_EVENT: &str = "mail-sync-changed";
/// Emitted with `{ account, threadId, kind, error }` when the server refused
/// an action for good.
pub const ACTION_FAILED_EVENT: &str = "mail-sync-action-failed";
/// Emitted with `{ account, id, subject, error }` when a message in the
/// outbox was refused for good and given back.
pub const SEND_FAILED_EVENT: &str = "mail-sync-send-failed";
/// Emitted with `{ account, id, threadId }` when a message left the outbox.
pub const SENT_EVENT: &str = "mail-sync-sent";
/// Messages due for a while that could not go: the server was not reached.
pub const SEND_STUCK_EVENT: &str = "mail-sync-send-stuck";

const IMAP_HOST: &str = "imap.gmail.com";
const IMAP_PORT: u16 = 993;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Messages per UID FETCH during the full sync.
const FETCH_BATCH: usize = 200;
/// How long one IDLE waits before the worker looks around anyway. Short,
/// so a stop or a wake is felt within the minute.
const IDLE_WAIT: Duration = Duration::from_secs(60);
/// How often the worker asks for every UID to find deletions.
const DELETION_SWEEP: Duration = Duration::from_secs(3600);
/// How far back the worker fetches bodies on its own: the retention
/// window in docs/mail-local-store.md. Older mail is read on open.
pub(crate) const BODY_WINDOW_MS: i64 = 365 * 24 * 3600 * 1000;
/// Bodies per pass. Small, so a wake or a stop is felt between batches.
const BODY_BATCH: usize = 20;
/// Seconds before the next try after a session fails, by failure count.
const BACKOFF_SECS: [u64; 4] = [10, 30, 60, 300];
const HEADER_FIELDS: &str =
  "From To Cc Bcc Subject Date Message-ID In-Reply-To References Content-Type Content-Transfer-Encoding";
const SNIPPET_BYTES: usize = 2048;
const SNIPPET_CHARS: usize = 200;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleOauth {
  pub client_id: String,
  #[serde(default)]
  pub client_secret: String,
  pub token_endpoint: String,
}

impl Drop for GoogleOauth {
  fn drop(&mut self) {
    zeroize::Zeroize::zeroize(&mut self.client_secret);
  }
}

/// What the worker needs from the interface: the OAuth client, handed over once.
#[derive(Default)]
pub struct SyncConfig {
  google: Mutex<Option<GoogleOauth>>,
  /// Access tokens by mailbox, with when they stop being good. Stored as
  /// Zeroizing<String> so expiry replacement, disconnect, and exit wipe them.
  tokens: Mutex<HashMap<String, (zeroize::Zeroizing<String>, SystemTime)>>,
}

const TOKEN_KEEP: Duration = Duration::from_secs(50 * 60);

/// How long an on-demand connection is kept for the next request.
///
/// Opening one costs a TLS handshake, a sign-in, and a LIST: a few seconds
/// the reader felt on every file and every "show original". Kept idle a
/// while and used again; dropped once it has sat longer than this.
const ON_DEMAND_KEEP: Duration = Duration::from_secs(4 * 60);
/// How long an on-demand request waits for an answer. The worker's own
/// connection waits five minutes, which is right for IDLE; a reader
/// waiting for a file is not, and a kept connection that died quietly
/// while the machine slept should be found out in seconds.
const ON_DEMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// Signed-in connections for on-demand fetches, one per mailbox, waiting
/// for the next request. Taken out while in use, so two requests at once
/// each get their own.
#[derive(Default)]
pub struct OnDemandPool {
  idle: Mutex<HashMap<String, (Client, Vec<imap::MailboxName>, Instant)>>,
}

struct WorkerFlags {
  stop: Arc<AtomicBool>,
  wake: Arc<AtomicBool>,
  /// The mailbox is being removed: the worker drops its copy when it ends.
  forget: Arc<AtomicBool>,
}

/// The running workers, by mailbox.
#[derive(Default)]
pub struct SyncSupervisor {
  workers: Mutex<HashMap<String, WorkerFlags>>,
}

/// Put the config and the supervisor in state. Call from `setup_store`.
pub fn setup(app: &AppHandle) {
  app.manage(SyncConfig::default());
  app.manage(SyncSupervisor::default());
  app.manage(OnDemandPool::default());
}

/// Hand the worker the OAuth client it refreshes tokens with.
#[tauri::command]
pub fn mail_sync_configure(app: AppHandle, google: GoogleOauth) -> Result<(), String> {
  let config = app.state::<SyncConfig>();
  *config.google.locked() = Some(google);
  Ok(())
}

/// Start a worker for each mailbox that has none. Idempotent.
#[tauri::command]
pub fn mail_sync_start(app: AppHandle, accounts: Vec<String>) -> Result<Vec<String>, String> {
  {
    let config = app.state::<SyncConfig>();
    if config.google.locked().is_none() {
      return Err("the sync worker has no OAuth client yet; configure it first".into());
    }
  }
  let mut started = Vec::new();
  for account in accounts {
    let email = account.trim().to_lowercase();
    if email.is_empty() {
      continue;
    }
    if start_account(&app, email.clone()) {
      started.push(email);
    } else {
      retry_if_paused(&app, &email);
    }
  }
  Ok(started)
}

/// A running worker whose mailbox is paused tries again now, with a new
/// token. The app starts the sync again after a reconnect, and the worker
/// was then still waiting out its back-off with the old token, so the
/// "sync paused" line stayed for minutes after the reader had signed in
/// again (2026-10-13).
fn retry_if_paused(app: &AppHandle, email: &str) {
  let db = app.state::<MailDb>();
  let paused = matches!(db.sync_state_get(email, ""), Ok(Some(state)) if state.phase == "paused");
  if paused {
    forget_token(app, email);
    wake(app, email);
  }
}

/// Ask a worker to stop after its current step. The list hears at once
/// that the mailbox is no longer being read; the thread ends when it next
/// looks at the flag, within a batch or an IDLE.
#[tauri::command(async)]
///
/// With `forget`, the mailbox is being removed, and its copy goes too. The
/// worker can still be in a batch, and that batch lands after any drop done
/// now. So the worker drops the copy itself as it ends, after its last
/// write. On 2026-09-18 a batch landed after the drop, and a row stayed with
/// a short count: the list said "stopped" for a mailbox that was gone.
pub fn mail_sync_stop(app: AppHandle, account: String, forget: Option<bool>) -> Result<(), String> {
  // A kept on-demand connection goes with the worker: a disconnected
  // mailbox must not stay signed in from the last file it served.
  {
    let pool = app.state::<OnDemandPool>();
    pool.idle.locked().remove(&account.trim().to_lowercase());
  }
  let email = account.to_lowercase();
  let forget = forget.unwrap_or(false);
  let supervisor = app.state::<SyncSupervisor>();
  // Under the lock, so this and the worker's end are one after the other.
  let workers = supervisor.workers.locked();
  if let Some(flags) = workers.get(&email) {
    if forget {
      flags.forget.store(true, Ordering::SeqCst);
    }
    flags.stop.store(true, Ordering::SeqCst);
  }
  if forget {
    // Now as well, so the list loses the mailbox at once.
    drop_copy(&app, &email);
  } else {
    set_phase(&app, &email, "none");
  }
  Ok(())
}

/// Ask a worker to look at the server now rather than at the end of its IDLE.
#[tauri::command]
pub fn mail_sync_wake(app: AppHandle, account: String) -> Result<(), String> {
  let supervisor = app.state::<SyncSupervisor>();
  if let Some(flags) = supervisor.workers.locked().get(&account.to_lowercase()) {
    flags.wake.store(true, Ordering::SeqCst);
  }
  Ok(())
}

// ---------------------------------------------------------------------------
// On demand: bodies, files, and the source, fetched when the reader asks
// ---------------------------------------------------------------------------

/// A signed-in connection for one request, and the folder names to select.
fn on_demand_session(app: &AppHandle, email: &str) -> Result<(Client, Vec<imap::MailboxName>), String> {
  let credential = credential(app, email).map_err(|e| match e {
    SyncError::Failed(s) | SyncError::Transient(s) => s,
    SyncError::Stopped => "stopped".into(),
  })?;
  let mut client = Client::connect(IMAP_HOST, IMAP_PORT, CONNECT_TIMEOUT).map_err(|e| e.to_string())?;
  if let Err(e) = client.sign_in(email, &credential) {
    forget_token(app, email);
    return Err(auth_refusal_reason(&e).unwrap_or_else(|| e.to_string()));
  }
  client.set_read_timeout(ON_DEMAND_TIMEOUT).map_err(|e| e.to_string())?;
  let boxes = client.list().map_err(|e| e.to_string())?;
  Ok((client, boxes))
}

/// Run one on-demand request on a kept connection, or on a new one.
///
/// A kept connection may have been closed by the server while it sat; a
/// request that fails on it is made once more on a fresh one. The
/// connection goes back to the pool when the request is done.
pub(crate) fn with_on_demand<T>(
  app: &AppHandle,
  email: &str,
  mut request: impl FnMut(&mut Client, &[imap::MailboxName]) -> Result<T, String>,
) -> Result<T, String> {
  let pool = app.state::<OnDemandPool>();
  let kept = pool
    .idle
    .locked()
    .remove(email)
    .filter(|(_, _, at)| at.elapsed() < ON_DEMAND_KEEP);
  let keep = |client: Client, boxes: Vec<imap::MailboxName>| {
    // Only for a mailbox that is still connected: a request that was in
    // flight while the mailbox was disconnected must not leave it signed
    // in from the pool.
    let supervisor = app.state::<SyncSupervisor>();
    if supervisor.workers.locked().contains_key(email) {
      pool.idle.locked().insert(email.to_string(), (client, boxes, Instant::now()));
    }
  };
  if let Some((mut client, boxes, _)) = kept {
    match request(&mut client, &boxes) {
      Ok(value) => {
        keep(client, boxes);
        return Ok(value);
      }
      Err(err) => {
        log::info!("[mail-sync] {email}: the kept connection did not serve ({err}); opening a new one");
      }
    }
  }
  let (mut client, boxes) = on_demand_session(app, email)?;
  let value = request(&mut client, &boxes)?;
  keep(client, boxes);
  Ok(value)
}

/// Keep the bodies of these messages, in the folder now selected.
///
/// By the message's structure, not the whole message: the server is
/// asked what the parts are, the text and the small inline pictures are
/// fetched, and every file is only listed by name, type, size, and
/// section — fetched when the reader asks for it. Reading whole
/// messages meant downloading every attachment to keep a paragraph, and
/// skipping any message over five megabytes, text and all.
///
/// Returns how many bodies were kept. A message whose structure the
/// server will not give is marked skipped.
fn keep_bodies(
  db: &MailDb,
  client: &mut Client,
  email: &str,
  wanted: &[(String, i64)],
) -> Result<usize, imap::ImapError> {
  let mut kept = 0;
  for chunk in wanted.chunks(10) {
    let set = chunk.iter().map(|(_, uid)| uid.to_string()).collect::<Vec<_>>().join(",");
    let structures = client.uid_fetch(&set, "UID BODYSTRUCTURE", None)?;
    for (message_id, uid) in chunk {
      let structure = structures
        .iter()
        .find(|f| f.uid().map(|u| u as i64 == *uid).unwrap_or(false))
        .and_then(|f| f.get("BODYSTRUCTURE"));
      let Some(structure) = structure else {
        let _ = db.messages_body_skipped(email, message_id);
        continue;
      };
      let plan = crate::mime::plan_parts(&crate::mime::structure_parts(structure));
      let sections: Vec<String> = plan
        .text
        .iter()
        .chain(plan.html.iter())
        .chain(plan.inline.iter())
        .chain(plan.calendars.iter())
        .map(|p| p.section.clone())
        .collect();
      let mut fetched: HashMap<String, Vec<u8>> = HashMap::new();
      if !sections.is_empty() {
        let items = sections.iter().map(|s| format!("BODY.PEEK[{s}]")).collect::<Vec<_>>().join(" ");
        let parts = client.uid_fetch(&uid.to_string(), &format!("UID {items}"), None)?;
        if let Some(f) = parts.first() {
          for section in &sections {
            // By exact name: "BODY[1.1]" is a prefix of "BODY[1.12]".
            let name = format!("BODY[{section}]");
            if let Some(bytes) = f.get(&name).and_then(Item::as_bytes) {
              fetched.insert(section.clone(), bytes);
            }
          }
        }
      }
      let parsed = crate::mime::assemble(&plan, &fetched);
      let body = crate::messages::BodyRow {
        text: parsed.text,
        html: parsed.html,
        inline_images: serde_json::to_value(&parsed.inline_images).unwrap_or(json!({})),
        attachments: serde_json::to_value(&parsed.attachments).unwrap_or(json!([])),
      };
      if let Err(e) = db.bodies_put(email, message_id, &body) {
        log::warn!("[mail-sync] {email}: could not keep a body: {e}");
        continue;
      }
      kept += 1;
    }
  }
  Ok(kept)
}

/// Select the folder a row's UID belongs to: All Mail, Trash, or Junk.
pub(crate) fn select_logical(
  client: &mut Client,
  boxes: &[imap::MailboxName],
  logical: &str,
) -> Result<imap::SelectInfo, String> {
  let attr = match logical {
    "trash" => "\\Trash",
    "spam" => "\\Junk",
    _ => "\\All",
  };
  let raw = boxes
    .iter()
    .find(|b| b.attributes.iter().any(|a| a.eq_ignore_ascii_case(attr)))
    .map(|b| b.raw.clone())
    .unwrap_or_else(|| "[Gmail]/All Mail".to_string());
  client.select(&raw).map_err(|e| e.to_string())
}

/// Read these messages in full, parse them, and keep their bodies. Returns
/// how many were kept. Messages the copy does not know are skipped.
#[tauri::command]
pub async fn mail_sync_fetch_bodies(
  app: AppHandle,
  account: String,
  message_ids: Vec<String>,
) -> Result<usize, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let email = account.trim().to_lowercase();
    let db = app.state::<MailDb>();
    let uids = db.messages_uids_for(&email, &message_ids).map_err(|e| e.to_string())?;
    if uids.is_empty() {
      return Ok(0);
    }
    // By folder, since a UID means nothing outside its own.
    let mut by_folder: HashMap<String, Vec<(String, i64)>> = HashMap::new();
    for (id, uid, folder) in uids {
      by_folder.entry(folder).or_default().push((id, uid));
    }
    let kept = with_on_demand(&app, &email, |client, boxes| {
      let mut kept = 0;
      for (folder, uids) in &by_folder {
        select_logical(client, boxes, folder)?;
        kept += keep_bodies(&db, client, &email, uids).map_err(|e| e.to_string())?;
      }
      Ok(kept)
    })?;
    log::info!("[mail-sync] {email}: kept {kept} bodies on demand");
    Ok(kept)
  })
  .await
  .map_err(|e| e.to_string())?
}

/// One file of a message, by its IMAP section: the bytes, base64, with the
/// type and name the part's own headers give.
#[tauri::command]
pub async fn mail_sync_fetch_part(
  app: AppHandle,
  account: String,
  message_id: String,
  section: String,
) -> Result<serde_json::Value, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let email = account.trim().to_lowercase();
    if section.is_empty() || !section.chars().all(|c| c.is_ascii_digit() || c == '.') {
      return Err("bad section".into());
    }
    let db = app.state::<MailDb>();
    let uids = db.messages_uids_for(&email, std::slice::from_ref(&message_id)).map_err(|e| e.to_string())?;
    let Some((_, uid, folder)) = uids.first() else {
      return Err("the message is not in the local copy".into());
    };
    let items = format!("UID BODY.PEEK[{section}.MIME] BODY.PEEK[{section}]");
    let fetched = with_on_demand(&app, &email, |client, boxes| {
      select_logical(client, boxes, folder)?;
      client.uid_fetch(&uid.to_string(), &items, None).map_err(|e| e.to_string())
    })?;
    let Some(f) = fetched.first() else {
      return Err("the server had no such part".into());
    };
    let mime_head = f
      .body_section(&format!("BODY[{section}.MIME]"))
      .and_then(Item::as_bytes)
      .unwrap_or_default();
    let body = f
      .body_section(&format!("BODY[{section}]"))
      .and_then(Item::as_bytes)
      .unwrap_or_default();
    let (bytes, mime_type, filename) = crate::mime::decode_fetched_part(&mime_head, &body);
    Ok(json!({
      "bytesBase64": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
      "mimeType": mime_type,
      "filename": filename,
    }))
  })
  .await
  .map_err(|e| e.to_string())?
}

/// The message as it arrived, headers and all, base64.
#[tauri::command]
pub async fn mail_sync_fetch_source(
  app: AppHandle,
  account: String,
  message_id: String,
) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let email = account.trim().to_lowercase();
    let db = app.state::<MailDb>();
    let uids = db.messages_uids_for(&email, std::slice::from_ref(&message_id)).map_err(|e| e.to_string())?;
    let Some((_, uid, folder)) = uids.first() else {
      return Err("the message is not in the local copy".into());
    };
    let fetched = with_on_demand(&app, &email, |client, boxes| {
      select_logical(client, boxes, folder)?;
      client.uid_fetch(&uid.to_string(), "UID BODY.PEEK[]", None).map_err(|e| e.to_string())
    })?;
    let raw = fetched
      .first()
      .and_then(|f| f.body_section("BODY[]"))
      .and_then(Item::as_bytes)
      .ok_or_else(|| "the server sent no message".to_string())?;
    Ok(base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &raw))
  })
  .await
  .map_err(|e| e.to_string())?
}

/// An action on a thread: applied to the copy now, carried to the server
/// by the worker on its next pass, which this wakes.
#[tauri::command(async)]
pub fn mail_sync_action(
  app: AppHandle,
  account: String,
  thread_id: String,
  kind: String,
  payload: Option<serde_json::Value>,
) -> Result<i64, String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  let id = db
    .actions_apply_and_enqueue(&email, &thread_id, &kind, &payload.unwrap_or(json!({})))
    .map_err(|e| e.to_string())?;
  let _ = app.emit(CHANGED_EVENT, json!({ "account": email }));
  let supervisor = app.state::<SyncSupervisor>();
  if let Some(flags) = supervisor.workers.locked().get(&email) {
    flags.wake.store(true, Ordering::SeqCst);
  }
  Ok(id)
}

/// A message to send: into the outbox now, out over SMTP (Gmail) or the
/// provider's worker (Exchange, Outlook) as soon as it is woken, or at
/// `send_at` when one is given.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn mail_sync_send(
  app: AppHandle,
  account: String,
  thread_id: Option<String>,
  recipients: Vec<String>,
  raw: String,
  subject: Option<String>,
  to: Option<Vec<String>>,
  send_at: Option<i64>,
  draft_message_id: Option<String>,
  provider: Option<String>,
  rfc_message_id: Option<String>,
  attachments: Option<Vec<crate::outbox::OutboxAttachmentMeta>>,
  body_text: Option<String>,
  body_html: Option<String>,
) -> Result<i64, String> {
  let email = account.trim().to_lowercase();
  if recipients.is_empty() {
    return Err("a message needs a recipient".into());
  }
  // An address goes on the wire inside RCPT TO:<…>; one carrying a line
  // break or an angle bracket would end that command and start another.
  if let Some(bad) = recipients.iter().find(|r| {
    r.chars().any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>')
  }) {
    return Err(format!("\"{bad}\" is not an address"));
  }
  let db = app.state::<MailDb>();
  let extra = crate::outbox::OutboxExtra {
    provider: provider.as_deref(),
    rfc_message_id: rfc_message_id.as_deref(),
    attachments: attachments.as_deref(),
    body_text: body_text.as_deref(),
    body_html: body_html.as_deref(),
  };
  let id = db
    .outbox_enqueue_with(
      &email,
      thread_id.as_deref(),
      &recipients,
      &raw,
      subject.as_deref().unwrap_or(""),
      to.as_deref().unwrap_or(&[]),
      send_at,
      draft_message_id.as_deref(),
      extra,
    )
    .map_err(db_user_err)?;
  if provider.is_none() || provider.as_deref() == Some("gmail") {
    wake(&app, &email);
  }
  Ok(id)
}

/// Atomically claim due outbox rows for a JS-driven worker (Exchange or Outlook).
#[tauri::command(async)]
pub fn mail_outbox_take_due(
  app: AppHandle,
  account: String,
  provider: String,
) -> Result<Vec<serde_json::Value>, String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  let rows = db.outbox_take_due(&email, &provider, crate::db::now_ms()).map_err(db_user_err)?;
  Ok(
    rows
      .into_iter()
      .map(|(row, raw)| {
        let mut val = crate::outbox::row_json(&row);
        if let Some(map) = val.as_object_mut() {
          map.insert("raw".into(), json!(raw));
        }
        val
      })
      .collect(),
  )
}

/// Record that the provider accepted an outbox message, and tell the UI.
#[tauri::command(async)]
pub fn mail_outbox_record_sent(
  app: AppHandle,
  account: String,
  id: i64,
  thread_id: Option<String>,
  rfc_message_id: Option<String>,
) -> Result<(), String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  db.outbox_record_sent(id).map_err(db_user_err)?;
  let _ = app.emit(
    SENT_EVENT,
    json!({ "account": email, "id": id, "threadId": thread_id, "rfcMessageId": rfc_message_id }),
  );
  Ok(())
}

/// Record a transient network failure on an outbox message (releasing its claim).
/// When `unconfirmed` is true, the next pass checks Sent before retrying.
#[tauri::command(async)]
pub fn mail_outbox_unreachable(
  app: AppHandle,
  account: String,
  id: i64,
  error: String,
  unconfirmed: Option<bool>,
) -> Result<(), String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  let now = crate::db::now_ms();
  if unconfirmed == Some(true) {
    db.outbox_mark_unconfirmed(&email, id, &error).map_err(db_user_err)?;
    return Ok(());
  }
  let stuck = db.outbox_unreachable(&email, &[id], &error, now).map_err(db_user_err)?;
  if !stuck.is_empty() {
    let rows: Vec<_> = stuck.iter().map(|r| json!({ "id": r.id, "subject": r.subject })).collect();
    let _ = app.emit(SEND_STUCK_EVENT, json!({ "account": email, "messages": rows, "error": error }));
  }
  Ok(())
}

/// Clear `unconfirmed` after Sent verification proves the server does not hold it.
#[tauri::command(async)]
pub fn mail_outbox_clear_unconfirmed(app: AppHandle, account: String, id: i64) -> Result<bool, String> {
  let db = app.state::<MailDb>();
  db.outbox_clear_unconfirmed(&account.trim().to_lowercase(), id).map_err(db_user_err)
}

/// Record a server refusal or retryable error on an outbox message.
#[tauri::command(async)]
pub fn mail_outbox_failed(
  app: AppHandle,
  account: String,
  id: i64,
  subject: String,
  error: String,
  permanent: bool,
) -> Result<bool, String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  let gave_up = db.outbox_failed(id, &error, permanent).map_err(db_user_err)?;
  if gave_up {
    let _ = app.emit(
      SEND_FAILED_EVENT,
      json!({ "account": email, "id": id, "subject": subject, "error": error }),
    );
  }
  Ok(gave_up)
}

/// What the outbox holds for a mailbox, without the messages' source.
#[tauri::command(async)]
pub fn mail_sync_outbox(app: AppHandle, account: String) -> Result<Vec<serde_json::Value>, String> {
  let db = app.state::<MailDb>();
  let rows = db.outbox_list(&account.trim().to_lowercase()).map_err(db_user_err)?;
  Ok(rows.iter().map(crate::outbox::row_json).collect())
}

/// Provider-neutral alias for listing persistent outbox rows (used by Exchange/Outlook).
#[tauri::command(async)]
pub fn mail_outbox_list(app: AppHandle, account: String) -> Result<Vec<serde_json::Value>, String> {
  mail_sync_outbox(app, account)
}

/// A held message's words and Cc, for its page and for Edit.
#[tauri::command(async)]
pub fn mail_sync_outbox_words(app: AppHandle, account: String, id: i64) -> Result<serde_json::Value, String> {
  let db = app.state::<MailDb>();
  let raw = db.outbox_source(&account.trim().to_lowercase(), id).map_err(db_user_err)?;
  Ok(raw.map(|raw| crate::outbox::outbox_words(&raw)).unwrap_or(serde_json::Value::Null))
}

/// A held message's files, whole, for Unschedule (`outbox::outbox_attachments`).
#[tauri::command(async)]
pub fn mail_sync_outbox_attachments(app: AppHandle, account: String, id: i64) -> Result<serde_json::Value, String> {
  let db = app.state::<MailDb>();
  let raw = db.outbox_source(&account.trim().to_lowercase(), id).map_err(db_user_err)?;
  Ok(raw.map(|raw| crate::outbox::outbox_attachments(&raw)).unwrap_or(serde_json::Value::Null))
}

#[tauri::command(async)]
pub fn mail_sync_outbox_cancel(app: AppHandle, account: String, id: i64) -> Result<bool, String> {
  let db = app.state::<MailDb>();
  db.outbox_cancel(&account.trim().to_lowercase(), id).map_err(db_user_err)
}

#[tauri::command(async)]
pub fn mail_sync_outbox_send_now(app: AppHandle, account: String, id: i64) -> Result<bool, String> {
  let email = account.trim().to_lowercase();
  let db = app.state::<MailDb>();
  let found = db.outbox_send_now(&email, id).map_err(db_user_err)?;
  wake(&app, &email);
  Ok(found)
}

fn db_user_err(e: crate::db::DbError) -> String {
  log::warn!("[mail-sync] store error: {e}");
  e.user_message()
}

fn wake(app: &AppHandle, email: &str) {
  let supervisor = app.state::<SyncSupervisor>();
  let workers = supervisor.workers.locked();
  if let Some(flags) = workers.get(email) {
    flags.wake.store(true, Ordering::SeqCst);
  }
}

/// The mailboxes with a worker running.
#[tauri::command]
pub fn mail_sync_running(app: AppHandle) -> Result<Vec<String>, String> {
  let supervisor = app.state::<SyncSupervisor>();
  let mut names: Vec<String> = supervisor.workers.locked().keys().cloned().collect();
  names.sort();
  Ok(names)
}

fn start_account(app: &AppHandle, email: String) -> bool {
  let supervisor = app.state::<SyncSupervisor>();
  let mut workers = supervisor.workers.locked();
  if workers.contains_key(&email) {
    return false;
  }
  let stop = Arc::new(AtomicBool::new(false));
  let wake = Arc::new(AtomicBool::new(false));
  let forget = Arc::new(AtomicBool::new(false));
  workers.insert(
    email.clone(),
    WorkerFlags { stop: stop.clone(), wake: wake.clone(), forget: forget.clone() },
  );
  let handle = app.clone();
  thread::Builder::new()
    .name(format!("mail-sync {email}"))
    .spawn(move || run_worker(handle, email, stop, wake, forget))
    .expect("spawn sync worker");
  true
}

fn run_worker(
  app: AppHandle,
  email: String,
  stop: Arc<AtomicBool>,
  wake: Arc<AtomicBool>,
  forget: Arc<AtomicBool>,
) {
  let mut failures: usize = 0;
  let mut transient: usize = 0;
  while !stop.load(Ordering::SeqCst) {
    match session(&app, &email, &stop, &wake) {
      Ok(()) => {
        failures = 0;
        transient = 0;
      }
      Err(SyncError::Stopped) => break,
      Err(SyncError::Transient(reason)) => {
        // The connection went quiet or away. The next session picks up
        // where this one stopped, so the reader is told only when it
        // keeps happening.
        transient += 1;
        log::info!("[mail-sync] {email}: {reason}; reconnecting ({transient})");
        if transient >= 3 {
          set_paused(&app, &email, &format!("{reason} — reconnecting"));
        }
        let wait = if transient >= 3 { 30 } else { 2 };
        for _ in 0..wait {
          if stop.load(Ordering::SeqCst) || wake.swap(false, Ordering::SeqCst) {
            break;
          }
          thread::sleep(Duration::from_secs(1));
        }
      }
      Err(SyncError::Failed(reason)) => {
        log::warn!("[mail-sync] {email}: {reason}");
        set_paused(&app, &email, &reason);
        let wait = BACKOFF_SECS[failures.min(BACKOFF_SECS.len() - 1)];
        failures += 1;
        // A reconnect, or anything else that wakes the worker, ends the
        // wait: see `retry_if_paused`.
        for _ in 0..wait {
          if stop.load(Ordering::SeqCst) || wake.swap(false, Ordering::SeqCst) {
            break;
          }
          thread::sleep(Duration::from_secs(1));
        }
      }
    }
  }
  let supervisor = app.state::<SyncSupervisor>();
  let mut workers = supervisor.workers.locked();
  workers.remove(&email);
  if forget.load(Ordering::SeqCst) {
    drop_copy(&app, &email);
    log::info!("[mail-sync] {email}: worker stopped, copy dropped");
  } else {
    set_phase(&app, &email, "none");
    log::info!("[mail-sync] {email}: worker stopped");
  }
}

/// A removed mailbox's messages, bodies and sync state, gone.
fn drop_copy(app: &AppHandle, email: &str) {
  let db = app.state::<MailDb>();
  if let Err(e) = db.messages_clear_account(email, false) {
    log::warn!("[mail-sync] {email}: could not drop the copy: {e}");
  }
}

/// Record and announce a phase with nothing else changed. "none" is the
/// worker not running; the next start reads what is missing and goes live.
fn set_phase(app: &AppHandle, email: &str, phase: &str) {
  let db = app.state::<MailDb>();
  let mut state = db.sync_state_get(email, "").ok().flatten().unwrap_or_else(|| SyncState {
    account: email.to_string(),
    ..Default::default()
  });
  state.phase = phase.into();
  let _ = publish(Some(app), &db, &state);
}

#[derive(Debug)]
enum SyncError {
  Stopped,
  Failed(String),
  /// A dropped or silent connection: try again at once, and say nothing
  /// unless it keeps happening.
  Transient(String),
}

impl From<imap::ImapError> for SyncError {
  fn from(e: imap::ImapError) -> Self {
    if let Some(reason) = auth_refusal_reason(&e) {
      return SyncError::Failed(reason);
    }
    match e {
      imap::ImapError::Io(_) | imap::ImapError::Closed => SyncError::Transient(e.to_string()),
      other => SyncError::Failed(other.to_string()),
    }
  }
}

/// A refused sign-in, in the reader's terms.
///
/// The server's own line — `[AUTHENTICATIONFAILED] Invalid credentials` and
/// a block of JSON — was what the list showed, and nobody reading it knew
/// that the remedy was Reconnect. The interface looks for the word
/// "reconnect" to offer that button, so every refusal of the grant says it.
/// Gmail names the scope it wanted when the grant is short of it, which is
/// a grant made with the full-mail box unticked on Google's sign-in page:
/// that one says what to tick.
fn auth_refusal_reason(e: &imap::ImapError) -> Option<String> {
  let imap::ImapError::Refused { command, text } = e else {
    return None;
  };
  if !command.eq_ignore_ascii_case("AUTHENTICATE") {
    return None;
  }
  Some(if text.contains("mail.google.com") {
    "needs reconnect: the grant does not allow full access to the mailbox — connect again and tick every permission".to_string()
  } else {
    "needs reconnect: the mail server refused the grant".to_string()
  })
}

impl From<crate::db::DbError> for SyncError {
  fn from(e: crate::db::DbError) -> Self {
    SyncError::Failed(format!("store: {e}"))
  }
}

fn check_stop(stop: &AtomicBool) -> Result<(), SyncError> {
  if stop.load(Ordering::SeqCst) {
    Err(SyncError::Stopped)
  } else {
    Ok(())
  }
}

/// One connection's worth of work: sign in, select All Mail, fill or catch
/// up, then wait and watch until the connection or the worker ends.
/// A folder the worker keeps in the copy.
#[derive(Clone, Debug)]
pub(crate) struct SyncFolder {
  /// "" for All Mail, else "trash" or "spam": the store's key.
  logical: String,
  /// As the server names it, for SELECT.
  raw: String,
  /// The label a row from this folder carries. Gmail's X-GM-LABELS leaves
  /// out the selected folder's own, so the worker adds it.
  inject: Option<&'static str>,
}

/// How often the side folders are looked at between wakes.
const SIDE_EVERY: Duration = Duration::from_secs(300);

/// Connect and sign in. A refused Google token is tried once more, fresh:
/// the refused one may simply have expired (a laptop that slept, a token
/// another app copy refreshed). Only a fresh token refused means the grant
/// itself is short, and only that asks the reader to reconnect.
fn sign_in(app: &AppHandle, email: &str) -> Result<Client, SyncError> {
  let credential = credential(app, email)?;
  let mut client = Client::connect(IMAP_HOST, IMAP_PORT, CONNECT_TIMEOUT)?;
  let Err(first) = client.sign_in(email, &credential) else {
    return Ok(client);
  };
  forget_token(app, email);
  if !matches!(credential, Credential::OAuth(_)) || auth_refusal_reason(&first).is_none() {
    return Err(first.into());
  }
  log::info!("[mail-sync] {email}: the token was refused; trying once with a fresh one");
  let fresh = credential_fresh(app, email)?;
  let mut client = Client::connect(IMAP_HOST, IMAP_PORT, CONNECT_TIMEOUT)?;
  if let Err(e) = client.sign_in(email, &fresh) {
    forget_token(app, email);
    return Err(e.into());
  }
  Ok(client)
}

/// A credential with no cached token in it: bought from Google now.
fn credential_fresh(app: &AppHandle, email: &str) -> Result<Credential, SyncError> {
  forget_token(app, email);
  credential(app, email)
}

fn session(app: &AppHandle, email: &str, stop: &AtomicBool, wake: &AtomicBool) -> Result<(), SyncError> {
  let db = app.state::<MailDb>();
  let mut client = sign_in(app, email)?;
  let boxes = client.list()?;
  let named = |attr: &str| {
    boxes
      .iter()
      .find(|b| b.attributes.iter().any(|a| a.eq_ignore_ascii_case(attr)))
      .map(|b| b.raw.clone())
  };
  let all_mail = named("\\All").unwrap_or_else(|| "[Gmail]/All Mail".to_string());
  let folders = Folders {
    all_mail: all_mail.clone(),
    trash: named("\\Trash"),
    junk: named("\\Junk"),
    drafts: named("\\Drafts"),
  };
  let mut targets = vec![SyncFolder { logical: String::new(), raw: all_mail.clone(), inject: None }];
  if let Some(raw) = folders.trash.clone() {
    targets.push(SyncFolder { logical: "trash".into(), raw, inject: Some(TRASH) });
  }
  if let Some(raw) = folders.junk.clone() {
    targets.push(SyncFolder { logical: "spam".into(), raw, inject: Some(SPAM) });
  }

  /*
    What the reader wrote goes out before anything is read.

    The first read of a mailbox takes as long as the mailbox is big — an
    hour is ordinary — and the outbox used to wait for it: a message sent
    in that hour was shown as sent and went nowhere, and nothing said so.
    SMTP needs no IMAP state, so the outbox is emptied here, before the
    catch-up, and again between its batches whenever a send wakes the
    worker. A message that went out mid-sync is then read back from the
    server at once, so it stands at the top of Sent while the rest of the
    mailbox is still coming in.
  */
  flush_outbox(app, &db, email);
  let mut between = || wake.swap(false, Ordering::SeqCst) && flush_outbox(app, &db, email) > 0;

  // Each folder caught up in turn, All Mail first; then All Mail is the
  // one selected, and the one IDLE watches.
  let mut states: Vec<SyncState> = Vec::new();
  for folder in &targets {
    states.push(catch_up(Some(app), &db, &mut client, folder, email, stop, Some(&mut between))?);
  }
  replay_queue(&db, email);
  client.select(&all_mail)?;

  let mut last_sweep = Instant::now();
  let mut side_at = Instant::now();
  let mut sweep_now = true;
  let mut look_aside = true;
  loop {
    check_stop(stop)?;
    // What the reader wrote goes out first, then what the reader did, so
    // the pass that follows reads the server as it now is.
    let sent = flush_outbox(app, &db, email);
    let report = flush_actions(&db, &mut client, email, &folders)?;
    let mut reread = false;
    for (action, error) in report.given_up {
      log::warn!("[mail-sync] {email}: gave up on {} for {}: {error}", action.kind, action.thread_id);
      let _ = app.emit(
        ACTION_FAILED_EVENT,
        json!({ "account": email, "threadId": action.thread_id, "kind": action.kind, "error": error }),
      );
      // A refused "delete forever" took rows from the copy that the server
      // still has. The folder is read again, by a session that starts over.
      if let Some(folder) = crate::actions::purged_folder(&action) {
        db.messages_restart_folder(email, folder)?;
        reread = true;
      }
    }
    if reread {
      let _ = app.emit(CHANGED_EVENT, json!({ "account": email }));
      return Ok(());
    }
    let mut changed = live_pass(&db, &mut client, &targets[0], &mut states[0], email, &mut last_sweep, sweep_now)?
      || report.delivered > 0
      || sent > 0;
    sweep_now = false;
    states[0].phase = "live".into();
    states[0].last_ok_at = Some(crate::db::now_ms());
    publish(Some(app), &db, &states[0])?;

    // Trash and Junk: small, and looked at now and then, or when the
    // reader just did something that may have moved mail there.
    if look_aside || side_at.elapsed() >= SIDE_EVERY {
      for i in 1..targets.len() {
        client.select(&targets[i].raw)?;
        let mut sweep = Instant::now() - DELETION_SWEEP; // a side folder always checks deletions
        if live_pass(&db, &mut client, &targets[i], &mut states[i], email, &mut sweep, true)? {
          changed = true;
        }
        states[i].phase = "live".into();
        states[i].last_ok_at = Some(crate::db::now_ms());
        publish(Some(app), &db, &states[i])?;
      }
      side_at = Instant::now();
      look_aside = false;
      if back_to_all_mail(&db, &mut client, &targets[0], email)? {
        // Something left All Mail while another folder was selected: look
        // now, not at the hourly sweep. What Trash and Junk changed is
        // told first.
        if changed {
          let _ = app.emit(CHANGED_EVENT, json!({ "account": email }));
        }
        sweep_now = true;
        continue;
      }
    }

    if changed {
      let _ = app.emit(CHANGED_EVENT, json!({ "account": email }));
    }
    if wake.swap(false, Ordering::SeqCst) {
      look_aside = true;
      continue;
    }
    // Bodies for the last year, a batch at a time while nothing else is
    // asked of the session. While some remain the loop goes straight
    // round, since a live pass is cheap; IDLE waits only once they are
    // all in.
    check_stop(stop)?;
    if prefetch_bodies(&db, &mut client, email)? == BODY_BATCH {
      continue;
    }
    // The wake flag ends the wait: what the reader did goes out at once.
    match client.idle_until(IDLE_WAIT, Some(wake))? {
      imap::IdleEvent::Expunge(_) => {
        sweep_now = true;
        look_aside = true;
      }
      _ => {}
    }
    if client.pending.iter().any(|e| matches!(e, imap::IdleEvent::Expunge(_))) {
      sweep_now = true;
      look_aside = true;
    }
    client.pending.clear();
  }
}

/// One batch of bodies the copy lacks, newest first within the window.
/// All Mail must be selected. Returns how many were asked for; a batch
/// that comes back full means there are more.
fn prefetch_bodies(db: &MailDb, client: &mut Client, email: &str) -> Result<usize, SyncError> {
  let since = crate::db::now_ms() - BODY_WINDOW_MS;
  let wanted = db.messages_bodies_missing(email, since, i64::MAX, BODY_BATCH)?;
  if wanted.is_empty() {
    return Ok(0);
  }
  let asked = wanted.len();
  let kept = keep_bodies(db, client, email, &wanted).map_err(SyncError::from)?;
  if asked < BODY_BATCH {
    log::info!("[mail-sync] {email}: the last year's bodies are in ({kept} of {asked} in the last batch)");
  } else {
    log::debug!("[mail-sync] {email}: kept {kept} of {asked} bodies in the background");
  }
  Ok(asked)
}

/// What the worker does between two batches of a full sync, when it has
/// anything to do: empty the outbox if a send woke it. Answers true when a
/// message went out, so the sync reads the sent copy from the server at
/// once rather than at the end.
type BetweenBatches<'a> = &'a mut dyn FnMut() -> bool;

/// Select the folder, check its identity, and fill it if it is not live.
fn catch_up(
  app: Option<&AppHandle>,
  db: &MailDb,
  client: &mut Client,
  folder: &SyncFolder,
  email: &str,
  stop: &AtomicBool,
  between: Option<BetweenBatches<'_>>,
) -> Result<SyncState, SyncError> {
  let info = client.select(&folder.raw)?;
  let mut state = db.sync_state_get(email, &folder.logical)?.unwrap_or_else(|| SyncState {
    account: email.to_string(),
    folder: folder.logical.clone(),
    phase: "none".into(),
    ..Default::default()
  });
  state.last_error = None;

  // The server rebuilt the folder: every UID is new, and the rows are worthless.
  let validity = info.uid_validity.map(|v| v as i64);
  if state.uid_validity.is_some() && validity.is_some() && state.uid_validity != validity {
    log::info!("[mail-sync] {email}: UIDVALIDITY of {} changed, starting over", folder.raw);
    db.messages_clear_folder(email, &folder.logical)?;
    state.phase = "expired".into();
    state.highest_uid = None;
    state.highest_modseq = None;
    state.full_sync_cursor = None;
    state.full_sync_done = None;
    state.full_sync_total = None;
  }
  state.uid_validity = validity;

  if state.phase != "live" {
    full_sync(app, db, client, folder, &mut state, email, stop, between)?;
    /*
      The baseline for "what changed since" is the folder's modseq as it
      was when it was selected, before any of the fetching. The largest
      modseq among the rows fetched is not safe: a message fetched early
      and changed during the minutes the full sync took carries an old
      modseq in the copy, and a later batch can raise the baseline past
      the change. Reading a few changes twice costs nothing.
    */
    if let Some(at_select) = info.highest_modseq {
      state.highest_modseq = Some(at_select as i64);
    }
  }
  Ok(state)
}

#[allow(clippy::too_many_arguments)]
fn full_sync(
  app: Option<&AppHandle>,
  db: &MailDb,
  client: &mut Client,
  folder: &SyncFolder,
  state: &mut SyncState,
  email: &str,
  stop: &AtomicBool,
  mut between: Option<BetweenBatches<'_>>,
) -> Result<(), SyncError> {
  let mut uids = client.uid_search("ALL")?;
  uids.sort_unstable_by(|a, b| b.cmp(a));
  // Everything the search returned is at or below this. What the worker
  // sends while the batches run is filed by Gmail above it.
  let top_uid = uids.first().map(|u| *u as i64).unwrap_or(0);
  let known: HashSet<i64> = db.messages_known_uids(email, &folder.logical)?.into_iter().collect();
  let todo: Vec<u32> = uids.iter().copied().filter(|u| !known.contains(&(*u as i64))).collect();
  state.phase = "full".into();
  state.full_sync_total = Some(uids.len() as i64);
  state.full_sync_done = Some(known.len() as i64);
  publish(app, db, state)?;
  log::info!("[mail-sync] {email}: full sync of {}, {} of {} to read", folder.raw, todo.len(), uids.len());

  for chunk in todo.chunks(FETCH_BATCH) {
    check_stop(stop)?;
    let set = chunk.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
    let fetched = client.uid_fetch(&set, &fetch_items(), None)?;
    let rows: Vec<MessageRow> = fetched.iter().filter_map(|f| row_from(f, folder)).collect();
    db.messages_upsert(email, &rows)?;
    state.full_sync_done = Some(state.full_sync_done.unwrap_or(0) + chunk.len() as i64);
    state.full_sync_cursor = chunk.last().map(|u| *u as i64);
    publish(app, db, state)?;
    // A send that arrived during the batch goes out now, and its copy
    // comes in now: the reader sees it at the top of Sent, over a list
    // that is still filling.
    if let Some(between) = between.as_mut() {
      if between() {
        fetch_new_above(db, client, folder, email, top_uid)?;
      }
    }
    if let Some(app) = app {
      let _ = app.emit(CHANGED_EVENT, json!({ "account": email }));
    }
  }

  let (high_uid, high_modseq) = db.messages_high_water(email, &folder.logical)?;
  state.highest_uid = high_uid;
  state.highest_modseq = high_modseq;
  state.phase = "live".into();
  state.last_ok_at = Some(crate::db::now_ms());
  publish(app, db, state)?;
  Ok(())
}

/// The messages above a UID, into the copy. True when there were any.
/// `n:*` also returns the last message when nothing is above n, so the
/// UID is checked.
fn fetch_new_above(
  db: &MailDb,
  client: &mut Client,
  folder: &SyncFolder,
  email: &str,
  high_uid: i64,
) -> Result<bool, SyncError> {
  let fetched = client.uid_fetch(&format!("{}:*", high_uid + 1), &fetch_items(), None)?;
  let rows: Vec<MessageRow> = fetched
    .iter()
    .filter(|f| f.uid().map(|u| u as i64 > high_uid).unwrap_or(false))
    .filter_map(|f| row_from(f, folder))
    .collect();
  if rows.is_empty() {
    return Ok(false);
  }
  db.messages_upsert(email, &rows)?;
  Ok(true)
}

/// Select All Mail again after a look at Trash and Junk. True when it holds
/// fewer messages than the copy: something was deleted meanwhile.
///
/// A server tells of a deletion (EXPUNGE) only in the folder that is
/// selected, and Gmail does not replay them (no QRESYNC). A message deleted
/// in All Mail while Trash was open — a send undone in Gmail on the web,
/// which takes the sent message back out — went unnoticed until the hourly
/// sweep, and stood in the list as sent until then (2026-10-18). The count
/// SELECT gives is the cheap check: fewer than the copy holds means a sweep
/// is due. More is only new mail, which the next pass fetches anyway.
fn back_to_all_mail(db: &MailDb, client: &mut Client, all_mail: &SyncFolder, email: &str) -> Result<bool, SyncError> {
  let info = client.select(&all_mail.raw)?;
  let known = db.messages_count_known(email, &all_mail.logical)?;
  Ok((info.exists as i64) < known)
}

/// What is new above the highest UID, what changed since the highest
/// modseq, and now and then what is gone. True when rows changed.
fn live_pass(
  db: &MailDb,
  client: &mut Client,
  folder: &SyncFolder,
  state: &mut SyncState,
  email: &str,
  last_sweep: &mut Instant,
  sweep_now: bool,
) -> Result<bool, SyncError> {
  let high_uid = state.highest_uid.unwrap_or(0);
  let mut changed = fetch_new_above(db, client, folder, email, high_uid)?;

  // Flags and labels that moved.
  if let Some(modseq) = state.highest_modseq {
    let moved = client.uid_fetch("1:*", "UID FLAGS X-GM-LABELS MODSEQ", Some(modseq as u64))?;
    let mut unknown: Vec<u32> = Vec::new();
    for f in &moved {
      let Some(uid) = f.uid() else { continue };
      if uid as i64 > high_uid {
        continue; // already read above
      }
      let flags = f.flags();
      let mut labels = labels_from(f, &flags);
      if let Some(l) = folder.inject {
        if !labels.iter().any(|x| x == l) {
          labels.push(l.into());
        }
      }
      let known = db.messages_set_flags(
        email,
        &folder.logical,
        uid as i64,
        Some(!flags.iter().any(|x| x.eq_ignore_ascii_case("\\Seen"))),
        Some(flags.iter().any(|x| x.eq_ignore_ascii_case("\\Flagged"))),
        Some(&labels),
        f.get("MODSEQ").and_then(Item::as_u64).map(|m| m as i64),
      )?;
      if known {
        changed = true;
      } else {
        unknown.push(uid);
      }
    }
    if !unknown.is_empty() {
      let set = unknown.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
      let fetched = client.uid_fetch(&set, &fetch_items(), None)?;
      let rows: Vec<MessageRow> = fetched.iter().filter_map(|f| row_from(f, folder)).collect();
      if !rows.is_empty() {
        db.messages_upsert(email, &rows)?;
        changed = true;
      }
    }
  }

  // Deletions, by comparing every UID now and then.
  if sweep_now || last_sweep.elapsed() >= DELETION_SWEEP {
    let present: HashSet<i64> = client.uid_search("ALL")?.into_iter().map(|u| u as i64).collect();
    let gone: Vec<i64> = db
      .messages_known_uids(email, &folder.logical)?
      .into_iter()
      .filter(|u| !present.contains(u))
      .collect();
    if !gone.is_empty() {
      db.messages_delete_uids(email, &folder.logical, &gone)?;
      changed = true;
    }
    *last_sweep = Instant::now();
  }

  let (high_uid, high_modseq) = db.messages_high_water(email, &folder.logical)?;
  state.highest_uid = high_uid.or(state.highest_uid);
  state.highest_modseq = match (high_modseq, state.highest_modseq) {
    (Some(a), Some(b)) => Some(a.max(b)),
    (a, b) => a.or(b),
  };
  // What the server said is written; what the server has not yet heard
  // goes back on top (MailDb::actions_replay).
  if changed {
    replay_queue(db, email);
  }
  Ok(changed)
}

fn replay_queue(db: &MailDb, email: &str) {
  if let Err(e) = db.actions_replay(email) {
    log::warn!("[mail-sync] {email}: could not apply the action queue again: {e}");
  }
}

/// Write the state and tell the interface. Without an app — the tests
/// drive the worker's steps against a scripted server — only written.
fn publish(app: Option<&AppHandle>, db: &MailDb, state: &SyncState) -> Result<(), SyncError> {
  db.sync_state_set(state)?;
  if let Some(app) = app {
    let _ = app.emit(STATE_EVENT, state);
  }
  Ok(())
}

fn set_paused(app: &AppHandle, email: &str, reason: &str) {
  let db = app.state::<MailDb>();
  let mut state = db.sync_state_get(email, "").ok().flatten().unwrap_or_else(|| SyncState {
    account: email.to_string(),
    ..Default::default()
  });
  state.phase = "paused".into();
  state.last_error = Some(reason.to_string());
  let _ = publish(Some(app), &db, &state);
}

/// An access token for the mailbox: the cached one while it is good,
/// else a fresh one from the stored refresh token.
/// Drop a cached token the server has just refused, so the next try
/// buys a new one instead of presenting the same dead token for the
/// rest of the hour — after the reader has already reconnected.
fn forget_token(app: &AppHandle, email: &str) {
  let config = app.state::<SyncConfig>();
  // Dropping Zeroizing<String> overwrites the buffer automatically.
  let _ = config.tokens.locked().remove(email);
}

/*
  A Gmail mailbox connected with an app password.

  The internal app's Google sign-in takes only the organization's own
  accounts, so a personal Gmail gets in another way: an app password, which
  Gmail's IMAP and SMTP servers take with no Google sign-in. It is kept
  where a Google grant is kept, in the keychain item for the mailbox, marked
  so it is never sent to Google as a refresh token. Saving, removing and
  sharing between the apps then work as they do for a grant.
*/
pub const APP_PASSWORD_MARK: &str = "app-password:";

/// How the mailbox signs in: its app password, or a fresh Google token.
fn credential(app: &AppHandle, email: &str) -> Result<Credential, SyncError> {
  let db = app.state::<MailDb>();
  if let Some(secret) = db.refresh_token("gmail", email)? {
    if let Some(password) = secret.strip_prefix(APP_PASSWORD_MARK) {
      return Ok(Credential::Password(password.to_string()));
    }
  }
  access_token(app, email).map(|t| Credential::OAuth(t.as_str().to_string()))
}

/// Check an app password before the mailbox is saved: sign in to Gmail's
/// IMAP server with it, and say what the server said if it refused.
#[tauri::command(async)]
pub fn mail_check_gmail_app_password(email: String, password: String) -> Result<(), String> {
  let email = email.trim().to_lowercase();
  let raw_password = zeroize::Zeroizing::new(password);
  // Google shows it in four groups of four; the spaces are not part of it.
  let password = zeroize::Zeroizing::new(
    raw_password.chars().filter(|c| !c.is_whitespace()).collect::<String>(),
  );
  if email.is_empty() || password.is_empty() {
    return Err("Enter the Gmail address and the app password".into());
  }
  let mut client = Client::connect(IMAP_HOST, IMAP_PORT, CONNECT_TIMEOUT)
    .map_err(|_| "Could not connect to Gmail. Check your internet connection.".to_string())?;
  let signed = client.authenticate_plain(&email, &password);
  client.logout();
  signed.map_err(|e| match e {
    imap::ImapError::Refused { .. } => "Gmail refused the app password. Check the password and try again.".into(),
    _ => "Could not sign in to Gmail. Try again.".into(),
  })
}

fn access_token(app: &AppHandle, email: &str) -> Result<zeroize::Zeroizing<String>, SyncError> {
  let config = app.state::<SyncConfig>();
  if let Some((token, until)) = config.tokens.locked().get(email) {
    if SystemTime::now() < *until {
      return Ok(token.clone());
    }
  }
  let token = fresh_access_token(app, email)?;
  // Replacing an expired entry drops and zeroizes the previous Zeroizing<String>.
  config
    .tokens
    .locked()
    .insert(email.to_string(), (token.clone(), SystemTime::now() + TOKEN_KEEP));
  Ok(token)
}

fn fresh_access_token(app: &AppHandle, email: &str) -> Result<zeroize::Zeroizing<String>, SyncError> {
  let google = {
    let config = app.state::<SyncConfig>();
    let guard = config.google.locked();
    guard.clone().ok_or_else(|| SyncError::Failed("no OAuth client configured".into()))?
  };
  let db = app.state::<MailDb>();
  let refresh = db
    .refresh_token("gmail", email)?
    .ok_or_else(|| SyncError::Failed("needs reconnect: no refresh token stored".into()))?;
  let mut form = HashMap::new();
  form.insert("client_id".to_string(), google.client_id.clone());
  if !google.client_secret.is_empty() {
    form.insert("client_secret".to_string(), google.client_secret.clone());
  }
  form.insert("refresh_token".to_string(), refresh.as_str().to_string());
  form.insert("grant_type".to_string(), "refresh_token".to_string());
  let mut reply =
    tauri::async_runtime::block_on(crate::oauth::oauth_token_request(google.token_endpoint.clone(), form))
      .map_err(SyncError::Failed)?;
  let status = reply.get("status").and_then(|s| s.as_u64()).unwrap_or(0);
  if status != 200 {
    let error = reply
      .pointer("/body/error")
      .and_then(|e| e.as_str())
      .unwrap_or("token refresh failed")
      .to_string();
    let reason = if error == "invalid_grant" {
      "needs reconnect: the grant was revoked or expired".to_string()
    } else {
      format!("token refresh failed ({status}): {error}")
    };
    return Err(SyncError::Failed(reason));
  }
  let token = reply
    .pointer_mut("/body/access_token")
    .and_then(|v| match v {
      serde_json::Value::String(s) => Some(zeroize::Zeroizing::new(std::mem::take(s))),
      _ => None,
    })
    .ok_or_else(|| SyncError::Failed("token reply had no access token".into()))?;
  if let Some(serde_json::Value::String(rt)) = reply.pointer_mut("/body/refresh_token") {
    zeroize::Zeroize::zeroize(rt);
  }
  Ok(token)
}
