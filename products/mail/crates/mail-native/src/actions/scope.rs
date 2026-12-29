//! Which messages of a conversation an action is about.

use rusqlite::params;
use serde_json::{json, Value};

use crate::db::DbResult;
use crate::imap::{Client, ImapError, Item};
use crate::messages::{DRAFT, INBOX, SENT, SPAM, TRASH};

/// The messages an action leaves alone: a pause hides them, so the reader
/// did not act on them (`held-back.ts`).
pub(super) fn excepted(payload: &Value) -> impl Iterator<Item = &str> {
  payload.get("except").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str)
}

/// The search for the messages of a thread that an action is about.
pub(super) fn thread_query(thrid: u64, payload: &Value) -> String {
  let mut query = format!("X-GM-THRID {thrid}");
  for id in excepted(payload).filter_map(|id| u64::from_str_radix(id, 16).ok()) {
    query.push_str(&format!(" NOT X-GM-MSGID {id}"));
  }
  query
}

/// What the copy held of a Gmail thread when the reader acted on it:
/// `{ uid, id }`, the highest UID of All Mail and the thread's newest message.
///
/// An action can wait for hours: offline, or during the first read. A reply
/// that came meanwhile was archived or thrown out with the thread, and the
/// reader never saw it (2026-12-29). None for the actions that are not about
/// what the reader saw, and for a mailbox that has no Gmail ids.
pub(super) fn known_of(tx: &rusqlite::Connection, account: &str, thread_id: &str, kind: &str, payload: &Value) -> DbResult<Option<Value>> {
  if !matches!(kind, "archive" | "trash" | "junk" | "move" | "read") || payload.get("folders").and_then(Value::as_bool) == Some(true) {
    return Ok(None);
  }
  let ids: Vec<String> = tx
    .prepare("SELECT message_id FROM messages WHERE account_email = ?1 AND thread_id = ?2")?
    .query_map(params![account, thread_id], |r| r.get(0))?
    .collect::<Result<_, _>>()?;
  let newest = ids.iter().filter_map(|id| u64::from_str_radix(id, 16).ok()).max();
  let uid: Option<i64> =
    tx.query_row("SELECT MAX(uid) FROM messages WHERE account_email = ?1 AND folder = ''", params![account], |r| r.get(0))?;
  Ok(newest.zip(uid).map(|(id, uid)| json!({ "uid": uid, "id": format!("{id:x}") })))
}

/// Gmail gives its message ids in the order the messages come.
fn newest_known(payload: &Value) -> Option<u64> {
  u64::from_str_radix(payload.get("known")?.get("id")?.as_str()?, 16).ok()
}

/// Did this message come after the reader acted on the thread.
pub(super) fn came_later(message_id: &str, payload: &Value) -> bool {
  match (newest_known(payload), u64::from_str_radix(message_id, 16)) {
    (Some(known), Ok(id)) => id > known,
    _ => false,
  }
}

/// The messages the server found, without those that came later.
///
/// A UID that the copy could know says enough. Only for a higher one is the
/// server asked which message it is: a message moved back from Trash has a
/// new UID and is not a new message.
pub(super) fn without_later(client: &mut Client, uids: Vec<u32>, payload: &Value) -> Result<Vec<u32>, ImapError> {
  let top = payload.get("known").and_then(|k| k.get("uid")).and_then(Value::as_i64);
  let (Some(top), Some(known)) = (top, newest_known(payload)) else {
    return Ok(uids);
  };
  let above: Vec<String> = uids.iter().filter(|uid| **uid as i64 > top).map(u32::to_string).collect();
  if above.is_empty() {
    return Ok(uids);
  }
  let later: Vec<u32> = client
    .uid_fetch(&above.join(","), "UID X-GM-MSGID", None)?
    .iter()
    .filter(|f| f.get("X-GM-MSGID").and_then(Item::as_u64).is_some_and(|id| id > known))
    .filter_map(|f| f.uid())
    .collect();
  Ok(uids.into_iter().filter(|uid| !later.contains(uid)).collect())
}

/// The rows of a thread that an action moves, in a mailbox where a message
/// is in one folder (Outlook). Sent replies and drafts stay where they are.
/// Gmail archives and trashes the whole conversation, and does not come here.
///
/// The same rule as `messagesToMove` in outlook-thread-move.ts, which moves
/// them on the server. The copy must agree: only what changed on the server
/// is read again.
pub(super) fn folder_rows(tx: &rusqlite::Connection, account: &str, thread_id: &str, kind: &str, label: Option<&str>) -> DbResult<Vec<String>> {
  let mut stmt = tx.prepare(
    "SELECT m.message_id, l.label FROM messages m
     LEFT JOIN message_labels l ON l.account_email = m.account_email AND l.message_id = m.message_id
     WHERE m.account_email = ?1 AND m.thread_id = ?2 ORDER BY m.sent_at, m.message_id",
  )?;
  let mut rows: Vec<(String, Vec<String>)> = Vec::new();
  for row in stmt.query_map(params![account, thread_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))? {
    let (id, label) = row?;
    if rows.last().map(|(last, _)| last != &id).unwrap_or(true) {
      rows.push((id, Vec::new()));
    }
    if let Some((_, labels)) = rows.last_mut() {
      labels.extend(label);
    }
  }
  // A sent mail that is in Trash or Junk now wears both labels for a time.
  let is_sent = |l: &[String]| l.iter().any(|x| x == SENT) && !l.iter().any(|x| x == TRASH || x == SPAM);
  let only_sent = rows.iter().filter(|(_, l)| !l.iter().any(|x| x == DRAFT)).all(|(_, l)| is_sent(l));
  let has = |l: &[String], names: &[&str]| l.iter().any(|x| names.contains(&x.as_str()));
  Ok(
    rows
      .into_iter()
      .filter(|(_, l)| {
        if has(l, &[DRAFT]) {
          return false;
        }
        if only_sent && kind != "archive" {
          return true;
        }
        match kind {
          "archive" => has(l, &[INBOX]),
          "unarchive" => !is_sent(l) && !has(l, &[INBOX, TRASH, SPAM]),
          "trash" | "move" => !is_sent(l) && !has(l, &[TRASH]),
          "junk" => !is_sent(l) && !has(l, &[TRASH, SPAM]),
          "untrash" => has(l, &[TRASH]),
          "notjunk" => has(l, &[SPAM]),
          "unmove" => label.is_some_and(|name| has(l, &[name])),
          _ => true,
        }
      })
      .map(|(id, _)| id)
      .collect(),
  )
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::actions::{flush_actions, Folders};
  use crate::db::MailDb;
  use crate::imap::fake_server;
  use crate::messages::MessageRow;

  const ME: &str = "vera@example.com";

  fn row(id: &str, uid: i64) -> MessageRow {
    MessageRow {
      message_id: id.into(),
      thread_id: "1a".into(),
      uid: Some(uid),
      sent_at: uid * 1000,
      unread: true,
      labels: vec![INBOX.into()],
      ..Default::default()
    }
  }

  fn labels_of(db: &MailDb, id: &str) -> Vec<String> {
    let conn = db.conn_mut();
    let mut stmt = conn.prepare("SELECT label FROM message_labels WHERE message_id = ?1 ORDER BY label").unwrap();
    let labels = stmt.query_map(params![id], |r| r.get::<_, String>(0)).unwrap().collect::<Result<_, _>>().unwrap();
    labels
  }

  /// Offline, the reader throws a conversation out. Before Mail is online
  /// again, somebody answers in it.
  #[test]
  fn a_reply_that_came_later_is_not_thrown_out_with_the_thread() {
    let db = MailDb::open_in_memory().unwrap();
    db.messages_upsert(ME, &[row("a1", 1), row("a2", 2)]).unwrap();
    db.actions_apply_and_enqueue(ME, "1a", "read", &json!({})).unwrap();
    db.actions_apply_and_enqueue(ME, "1a", "trash", &json!({})).unwrap();

    // Online: the new reply is read first, and the queue goes back on top.
    db.messages_upsert(ME, &[row("b7", 9)]).unwrap();
    db.actions_replay(ME).unwrap();
    assert_eq!(labels_of(&db, "a2"), vec![TRASH]);
    assert_eq!(labels_of(&db, "b7"), vec![INBOX], "the reply stays in the inbox");
    let unread: i64 =
      db.conn_mut().query_row("SELECT unread FROM messages WHERE message_id = 'b7'", [], |r| r.get(0)).unwrap();
    assert_eq!(unread, 1, "and it is still unread");

    // The server finds the reply in the thread too, and it is left out. The
    // one at 8 is an old message that has a new UID, so it goes along.
    let named = "* 1 FETCH (UID 8 X-GM-MSGID 161)\r\n* 2 FETCH (UID 9 X-GM-MSGID 183)\r\n{tag} OK\r\n";
    let stream = fake_server(vec![
      ("UID SEARCH X-GM-THRID 26", "* SEARCH 2 8 9\r\n{tag} OK\r\n"),
      ("UID FETCH 8,9 (UID X-GM-MSGID)", named),
      ("UID STORE 2,8 +FLAGS.SILENT (\\Seen)", "{tag} OK\r\n"),
      ("UID SEARCH X-GM-THRID 26", "* SEARCH 2 8 9\r\n{tag} OK\r\n"),
      ("UID FETCH 8,9 (UID X-GM-MSGID)", named),
      ("UID MOVE 2,8 \"[Gmail]/Trash\"", "{tag} OK\r\n"),
    ]);
    let mut client = Client::connect_plain(stream).unwrap();
    let folders = Folders { all_mail: "[Gmail]/All Mail".into(), trash: Some("[Gmail]/Trash".into()), junk: None, drafts: None };
    assert_eq!(flush_actions(&db, &mut client, ME, &folders).unwrap().delivered, 2);
  }

  /// An older message of the thread that the first read has not reached yet
  /// is a part of what the reader acted on.
  #[test]
  fn an_older_message_that_the_copy_lacks_goes_with_the_thread() {
    let db = MailDb::open_in_memory().unwrap();
    db.messages_upsert(ME, &[row("a2", 20)]).unwrap();
    db.actions_apply_and_enqueue(ME, "1a", "archive", &json!({})).unwrap();
    db.messages_upsert(ME, &[row("a1", 3)]).unwrap();
    db.actions_replay(ME).unwrap();
    assert!(labels_of(&db, "a1").is_empty());
  }
}
