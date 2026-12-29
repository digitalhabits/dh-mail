//! "Check Sent" on a Gmail message that may have gone.
//!
//! The connection went away after the whole message was handed over, or the
//! app stopped in the middle, so nobody knows if Gmail took it. The button
//! asks Gmail's own Sent for the message, by its Message-ID.
//!
//! - It is there: the message went, and leaves the outbox.
//! - It is not: the message is marked as not sent. The reader then has "Try
//!   again", and that sends it.
//! - Gmail does not answer: nothing changes, and the reader is told.
//!
//! Until 2026-12-29 the button sent the message again without a look, and
//! everybody on it could get it twice.

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::db::{DbResult, MailDb};
use crate::imap::{Client, MailboxName};
use crate::sync::{select_logical, with_on_demand, SEND_FAILED_EVENT, SENT_EVENT};
use rusqlite::{params, OptionalExtension};

const NOT_THERE: &str = "This message is not in Sent. It did not go.";
const NO_ID: &str = "Mail cannot find this message by itself. Look in Sent before you send it again.";
const NO_ANSWER: &str = "Mail could not reach Gmail to look in Sent. Nothing was sent. Try again later.";

/// What the check needs to know of the row.
pub struct Doubtful {
  pub subject: String,
  pub thread_id: Option<String>,
  pub rfc_message_id: Option<String>,
}

impl MailDb {
  /// The Gmail message, if nobody knows whether it went. None for any other
  /// row: "Send now" on those only sends.
  pub fn outbox_doubtful_gmail(&self, account: &str, id: i64) -> DbResult<Option<Doubtful>> {
    let conn = self.conn_mut();
    Ok(
      conn
        .query_row(
          "SELECT subject, thread_id, rfc_message_id FROM outbox
           WHERE id = ?1 AND account_email = ?2 AND unconfirmed = 1 AND failed_at IS NULL
             AND (provider IS NULL OR provider = 'gmail')",
          params![id, account],
          |r| Ok(Doubtful { subject: r.get(0)?, thread_id: r.get(1)?, rfc_message_id: r.get(2)? }),
        )
        .optional()?,
    )
  }

  /// It is known now that the message did not go.
  pub fn outbox_did_not_go(&self, account: &str, id: i64, why: &str) -> DbResult<()> {
    let conn = self.conn_mut();
    conn.execute(
      "UPDATE outbox SET unconfirmed = 0, claimed_at = NULL, last_error = ?3, failed_at = ?4
       WHERE id = ?1 AND account_email = ?2 AND unconfirmed = 1",
      params![id, account, why, crate::db::now_ms()],
    )?;
    Ok(())
  }
}

/// Is a message with this Message-ID in Gmail's Sent? Only there: a draft
/// of the same message can carry the same id.
fn in_sent(client: &mut Client, boxes: &[MailboxName], rfc_message_id: &str) -> Result<bool, String> {
  select_logical(client, boxes, "")?;
  let id = rfc_message_id.trim().trim_start_matches('<').trim_end_matches('>');
  let uids = client
    .uid_search_text("X-GM-RAW", &format!("in:sent rfc822msgid:{id}"))
    .map_err(|e| e.to_string())?;
  Ok(!uids.is_empty())
}

/// The check, for the button. Ok when the row was dealt with.
pub fn check_sent(app: &AppHandle, email: &str, id: i64, row: &Doubtful) -> Result<(), String> {
  let db = app.state::<MailDb>();
  let store = |e: crate::db::DbError| e.user_message();
  let rfc = row.rfc_message_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
  let went = match rfc {
    None => None,
    Some(rfc) => Some(with_on_demand(app, email, |client, boxes| in_sent(client, boxes, rfc)).map_err(|e| {
      log::warn!("[mail-sync] {email}: could not look in Sent for outbox message {id}: {e}");
      NO_ANSWER.to_string()
    })?),
  };
  if went == Some(true) {
    db.outbox_record_sent(id).map_err(store)?;
    log::info!("[mail-sync] {email}: outbox message {id} is in Sent");
    let _ = app.emit(
      SENT_EVENT,
      json!({ "account": email, "id": id, "threadId": row.thread_id, "rfcMessageId": row.rfc_message_id }),
    );
    return Ok(());
  }
  let why = if went.is_some() { NOT_THERE } else { NO_ID };
  db.outbox_did_not_go(email, id, why).map_err(store)?;
  log::info!("[mail-sync] {email}: outbox message {id} is not known to be in Sent");
  let _ = app.emit(
    SEND_FAILED_EVENT,
    json!({ "account": email, "id": id, "subject": row.subject, "error": why }),
  );
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::imap::fake_server;
  use crate::db::now_ms;

  const ME: &str = "vera@example.com";

  fn boxes() -> Vec<MailboxName> {
    let stream = fake_server(vec![(
      "LIST",
      "* LIST (\\HasNoChildren \\All) \"/\" \"[Gmail]/All Mail\"\r\n{tag} OK done\r\n",
    )]);
    Client::connect_plain(stream).unwrap().list().unwrap()
  }

  #[test]
  fn sent_is_asked_for_the_message_by_its_id() {
    for (answer, there) in [("* SEARCH 12\r\n{tag} OK\r\n", true), ("* SEARCH\r\n{tag} OK\r\n", false)] {
      let stream = fake_server(vec![
        ("SELECT \"[Gmail]/All Mail\"", "* OK [UIDVALIDITY 7] ok\r\n{tag} OK done\r\n"),
        ("UID SEARCH X-GM-RAW \"in:sent rfc822msgid:one@mail.example\"", answer),
      ]);
      let mut client = Client::connect_plain(stream).unwrap();
      assert_eq!(in_sent(&mut client, &boxes(), "<one@mail.example>").unwrap(), there);
    }
  }

  /// The one rule: a message that may have gone is never due by itself, and
  /// it is due after "Try again" only when Sent did not have it.
  #[test]
  fn a_message_that_is_not_in_sent_goes_only_when_the_reader_asks_again() {
    let db = MailDb::open_in_memory().unwrap();
    let to = ["bo@example.org".to_string()];
    let id = db.outbox_enqueue(ME, None, &to, "raw", "Hello", &[], None, None).unwrap();
    assert!(db.outbox_doubtful_gmail(ME, id).unwrap().is_none(), "an ordinary message is not in doubt");
    db.outbox_mark_unconfirmed(ME, id, "the line went quiet").unwrap();
    assert!(db.outbox_doubtful_gmail(ME, id).unwrap().is_some());
    db.outbox_did_not_go(ME, id, NOT_THERE).unwrap();
    assert!(db.outbox_doubtful_gmail(ME, id).unwrap().is_none());
    assert_eq!(db.outbox_list(ME).unwrap()[0].status(now_ms()), "failed");
    assert!(db.outbox_due(ME, now_ms()).unwrap().is_empty(), "the check itself sends nothing");
    assert!(db.outbox_send_now(ME, id).unwrap());
    assert_eq!(db.outbox_due(ME, now_ms()).unwrap().len(), 1);
  }
}
