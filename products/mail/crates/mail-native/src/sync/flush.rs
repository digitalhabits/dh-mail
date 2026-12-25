//! The outbox: send each message whose time has come, over SMTP.

use super::*;

/// Every message in the outbox whose time has come, over SMTP. Returns how
/// many went. A connection that fails is tried again next pass; a refusal
/// gives the message back to the reader with the server's words.
pub(super) fn flush_outbox(app: &AppHandle, db: &MailDb, email: &str) -> usize {
  let now = crate::db::now_ms();
  let cut_off = db.outbox_note_interrupted(email, now).unwrap_or_else(|e| {
    log::warn!("[mail-sync] {email}: could not look for sends that were cut off: {e}");
    Vec::new()
  });
  let mut confirmed = Vec::new();
  // First check any unconfirmed Gmail rows against our local synced copy:
  // if IMAP already pulled the sent copy in, mark the row sent so it never
  // lingers or gets retried.
  if let Ok(unconfirmed_rows) = db.outbox_due_for(email, Some("gmail"), now, true) {
    for (row, _) in unconfirmed_rows.into_iter().filter(|(r, _)| r.unconfirmed) {
      if let Some(rfc_id) = row.rfc_message_id.as_deref() {
        if db.messages_has_rfc_id(email, rfc_id).unwrap_or(false) {
          let _ = db.outbox_record_sent(row.id);
          confirmed.push(row.id);
          let _ = app.emit(
            SENT_EVENT,
            json!({ "account": email, "id": row.id, "threadId": row.thread_id, "rfcMessageId": row.rfc_message_id }),
          );
        }
      }
    }
  }
  // Nobody knows if these went: the reader is told, and decides.
  for row in cut_off.iter().filter(|r| !confirmed.contains(&r.id)) {
    log::warn!("[mail-sync] {email}: send of outbox message {} was cut off", row.id);
    let _ = app.emit(
      SEND_FAILED_EVENT,
      json!({ "account": email, "id": row.id, "subject": row.subject, "error": row.last_error, "unconfirmed": true }),
    );
  }
  let due = match db.outbox_due(email, now) {
    Ok(rows) => rows,
    Err(e) => {
      log::warn!("[mail-sync] {email}: could not read the outbox: {e}");
      return 0;
    }
  };
  if due.is_empty() {
    return 0;
  }
  let credential = match credential(app, email) {
    Ok(c) => c,
    Err(_) => return 0,
  };
  let mut smtp = match crate::smtp::connect_gmail(CONNECT_TIMEOUT)
    .and_then(|mut s| s.sign_in(email, &credential).map(|_| s))
  {
    Ok(s) => s,
    Err(e) => {
      log::warn!("[mail-sync] {email}: could not reach the mail server to send: {}", e.for_log());
      // Kept on each message, and said once one has waited too long. Before,
      // nothing reached the screen, and the message showed as sent.
      let user_err = e.user_message();
      let ids: Vec<i64> = due.iter().map(|(row, _)| row.id).collect();
      match db.outbox_unreachable(email, &ids, &user_err, now) {
        Ok(stuck) if !stuck.is_empty() => {
          let rows: Vec<_> = stuck.iter().map(|r| json!({ "id": r.id, "subject": r.subject })).collect();
          let _ = app.emit(SEND_STUCK_EVENT, json!({ "account": email, "messages": rows, "error": user_err }));
        }
        Ok(_) => {}
        Err(err) => log::warn!("[mail-sync] {email}: could not note the unreached server: {err}"),
      }
      if e.is_auth() {
        forget_token(app, email);
        set_paused(app, email, "needs reconnect: the mail server refused the grant");
      }
      return 0;
    }
  };
  let mut sent = 0;
  for (row, raw) in due {
    /*
      Taken before it is sent, and only by one.

      Two workers can be looking at one store: a second copy of the app,
      or the same copy started again over a first that is still running.
      Both then found this row due, opened a connection of their own, and
      sent it — and the message went twice, to everybody on it. The claim
      is the one write they cannot both win.
    */
    match db.outbox_claim(row.id, crate::db::now_ms()) {
      Ok(true) => {}
      Ok(false) => {
        log::info!("[mail-sync] {email}: outbox message {} is already being sent by another worker; leaving it", row.id);
        continue;
      }
      Err(e) => {
        log::warn!("[mail-sync] {email}: could not take the message on: {e}");
        continue;
      }
    }
    match smtp.send(email, &row.recipients, raw.as_bytes()) {
      Ok(_) => {
        db.outbox_record_sent(row.id).unwrap_or_else(|e| log::error!("[mail-sync] outbox message {} went out, but the store did not record it: {e}", row.id));
        sent += 1;
        // The draft it was written from goes now, not when the send was
        // queued: a message refused for good used to take its only copy
        // with it.
        if let Some(draft) = &row.draft_message_id {
          let thread = row.thread_id.clone().unwrap_or_default();
          if let Err(e) = db.actions_apply(email, &thread, "discardDraft", &json!({ "messageId": draft }), true) {
            log::warn!("[mail-sync] {email}: could not discard the sent draft: {e}");
          }
        }
        // By the outbox row, never the subject or the addresses: the log is a
        // file on disk, and no one's mail belongs in it (CASA, 2026-10-19).
        log::info!("[mail-sync] {email}: sent outbox message {} to {} recipient(s)", row.id, row.recipients.len());
        let _ = app.emit(
          SENT_EVENT,
          json!({ "account": email, "id": row.id, "threadId": row.thread_id, "rfcMessageId": row.rfc_message_id }),
        );
      }
      Err(err @ SmtpError::Unconfirmed(_)) => {
        let msg = err.user_message();
        log::warn!("[mail-sync] {email}: send of outbox message {} unconfirmed: {}", row.id, err.for_log());
        let _ = db.outbox_mark_unconfirmed(email, row.id, &msg);
        let _ = app.emit(
          SEND_FAILED_EVENT,
          json!({ "account": email, "id": row.id, "subject": row.subject, "error": msg, "unconfirmed": true }),
        );
        break;
      }
      Err(e) => {
        let permanent = e.is_permanent();
        let user_err = e.user_message();
        log::warn!("[mail-sync] {email}: send of outbox message {} failed: {}", row.id, e.for_log());
        match db.outbox_failed(row.id, &user_err, permanent) {
          Ok(true) => {
            let _ = app.emit(
              SEND_FAILED_EVENT,
              json!({ "account": email, "id": row.id, "subject": row.subject, "error": user_err }),
            );
          }
          Ok(false) => {}
          Err(err) => log::warn!("[mail-sync] {email}: could not record a failed send: {err}"),
        }
        if matches!(e, SmtpError::Io(_) | SmtpError::Protocol(_) | SmtpError::Unconfirmed(_)) {
          break; // the connection is gone; the rest wait for the next pass
        }
      }
    }
  }
  smtp.quit();
  sent
}
