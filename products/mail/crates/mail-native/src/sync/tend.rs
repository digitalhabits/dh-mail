//! What the worker does between two batches of a full sync.

use super::*;

/// How often a full sync stops for what is new, when nothing wakes it.
pub(super) const TEND_EVERY: Duration = Duration::from_secs(60);

/// What the worker does between two batches of a full sync: see `tend`.
/// The parts that need the app come in as functions, so the tests can
/// drive the rest against a scripted server.
pub(super) struct Between<'a> {
  /// Is there a reason to stop now: something woke the worker, or it is time.
  pub(super) due: &'a mut dyn FnMut() -> bool,
  /// Send what is in the outbox.
  pub(super) send: &'a mut dyn FnMut(),
  /// Hear of the actions that were delivered or refused.
  pub(super) told: &'a mut dyn FnMut(crate::actions::FlushReport) -> Result<(), SyncError>,
  /// All Mail: where new mail comes, and where actions are done.
  pub(super) main: &'a SyncFolder,
  pub(super) folders: &'a Folders,
}

/// Between two batches: what the reader wrote and did goes out, and mail
/// that came since is read. `current` is the folder being filled, and it is
/// the selected one again afterwards.
pub(super) fn tend(
  db: &MailDb,
  client: &mut Client,
  between: &mut Between<'_>,
  current: &SyncFolder,
  email: &str,
  top_uid: i64,
) -> Result<(), SyncError> {
  if !(between.due)() {
    return Ok(());
  }
  let main = between.main;
  let elsewhere = current.raw != main.raw;
  (between.send)();
  if elsewhere {
    client.select(&main.raw)?;
  }
  let report = flush_actions(db, client, email, between.folders)?;
  (between.told)(report)?;
  // The server says what is new only when it is asked something.
  client.noop()?;
  // The newest batch is read first, so the highest UID in the copy is the
  // top of what is known, also after an earlier stop here.
  let known = db.messages_high_water(email, &main.logical)?.0.unwrap_or(0);
  let top = if elsewhere { known } else { known.max(top_uid) };
  fetch_new_above(db, client, main, email, top)?;
  if elsewhere {
    client.select(&current.raw)?;
  }
  Ok(())
}

/// Tell the interface of the actions the server refused for good. True when
/// one was a "delete forever": it took rows from the copy that the server
/// still has, so that folder must be read again.
pub(super) fn tell_given_up(app: &AppHandle, db: &MailDb, email: &str, report: crate::actions::FlushReport) -> Result<bool, SyncError> {
  let mut reread = false;
  for (action, error) in report.given_up {
    log::warn!("[mail-sync] {email}: gave up on {} for {}: {error}", action.kind, action.thread_id);
    let _ = app.emit(
      ACTION_FAILED_EVENT,
      json!({ "account": email, "threadId": action.thread_id, "kind": action.kind, "error": error }),
    );
    if let Some(folder) = crate::actions::purged_folder(&action) {
      db.messages_restart_folder(email, folder)?;
      reread = true;
    }
  }
  Ok(reread)
}
