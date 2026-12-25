//! Which messages of a conversation an action is about.

use rusqlite::params;
use serde_json::Value;

use crate::db::DbResult;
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
