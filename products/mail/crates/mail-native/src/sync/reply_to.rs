//! Reply-To for the mail that was read before the app read that header.

use super::*;

/// Messages for each request. The answer is a line or nothing for each.
const REPLY_TO_BATCH: usize = 500;

/// Read Reply-To for one batch of the last year's mail. All Mail must be
/// selected. True when there can be more. A message that the server says
/// nothing about counts as read, or it would be asked for without end.
pub(super) fn fill_reply_to(db: &MailDb, client: &mut Client, email: &str) -> Result<bool, SyncError> {
  let since = crate::db::now_ms() - BODY_WINDOW_MS;
  let wanted = db.messages_reply_to_missing(email, since, REPLY_TO_BATCH)?;
  if wanted.is_empty() {
    return Ok(false);
  }
  let set = wanted.iter().map(|(_, uid)| uid.to_string()).collect::<Vec<_>>().join(",");
  let fetched = client.uid_fetch(&set, "UID BODY.PEEK[HEADER.FIELDS (REPLY-TO)]", None)?;
  let named: HashMap<i64, Vec<Address>> = fetched
    .iter()
    .filter_map(|f| {
      let block = f.body_section("BODY[HEADER").and_then(Item::as_bytes).unwrap_or_default();
      Some((f.uid()? as i64, rows::reply_to_of(&imap::parse_headers(&block))))
    })
    .collect();
  let read: Vec<(String, Vec<Address>)> =
    wanted.iter().map(|(id, uid)| (id.clone(), named.get(uid).cloned().unwrap_or_default())).collect();
  db.messages_set_reply_to(email, &read)?;
  Ok(wanted.len() == REPLY_TO_BATCH)
}
