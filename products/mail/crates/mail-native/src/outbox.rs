//! The outbox: a message the reader has sent, until the server has it.
//!
//! A send is written here first and shown as sent. The worker carries it
//! over SMTP as soon as it is woken — before a first sync, and between its
//! batches — retries a connection that failed, gives a
//! refused message back to the reader with the server's words, and holds a
//! message with a time until that time. Gmail files the sent copy itself,
//! and the live sync brings it into the copy. See docs/mail-local-store.md,
//! section 7.

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::{now_ms, DbError, DbResult, MailDb};
use crate::lock::LockExt;

pub const SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS outbox (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    account_email    TEXT NOT NULL,
    thread_id        TEXT,
    recipients_json  TEXT NOT NULL,
    raw              TEXT NOT NULL,
    subject          TEXT NOT NULL DEFAULT '',
    to_json          TEXT NOT NULL DEFAULT '[]',
    send_at          INTEGER NOT NULL,
    attempts         INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT,
    created_at       INTEGER NOT NULL,
    failed_at        INTEGER,
    draft_message_id TEXT,
    claimed_at       INTEGER,
    provider         TEXT,
    rfc_message_id   TEXT,
    unconfirmed      INTEGER NOT NULL DEFAULT 0,
    attachments_json TEXT,
    body_text        TEXT,
    body_html        TEXT
  );
  CREATE INDEX IF NOT EXISTS outbox_account_idx ON outbox (account_email, send_at);
"#;

/// Columns added after the table first shipped. A store from before them
/// gets them here. An upgrade step in schema.rs calls this.
pub fn add_columns(conn: &rusqlite::Connection) -> DbResult<()> {
  crate::schema::add_column(conn, "outbox", "failed_at", "INTEGER")?;
  crate::schema::add_column(conn, "outbox", "draft_message_id", "TEXT")?;
  crate::schema::add_column(conn, "outbox", "claimed_at", "INTEGER")?;
  Ok(())
}

/// Step 2 columns: multi-provider outbox (Exchange, Outlook, Gmail), stable
/// RFC Message-ID for dedup and Sent checks, unconfirmed state after a
/// mid-flight connection drop, and cached preview words and file metadata.
pub fn add_columns_v2(conn: &rusqlite::Connection) -> DbResult<()> {
  crate::schema::add_column(conn, "outbox", "provider", "TEXT")?;
  crate::schema::add_column(conn, "outbox", "rfc_message_id", "TEXT")?;
  crate::schema::add_column(conn, "outbox", "unconfirmed", "INTEGER NOT NULL DEFAULT 0")?;
  crate::schema::add_column(conn, "outbox", "attachments_json", "TEXT")?;
  crate::schema::add_column(conn, "outbox", "body_text", "TEXT")?;
  crate::schema::add_column(conn, "outbox", "body_html", "TEXT")?;
  Ok(())
}

/// Tries at a connection that keeps failing before the message is given back.
pub const MAX_ATTEMPTS: i64 = 20;

/// How long a message may wait for a server it cannot reach before the
/// reader is told. A network that shuts the mail port kept a message in the
/// outbox all day, shown as sent, with nothing on the screen (2026-11-11).
pub const STUCK_AFTER_MS: i64 = 10 * 60 * 1000;

/// How long a claim on a message is believed.
///
/// A worker takes a message before it sends it, and lets go if the send
/// fails. Nothing lets go if the process dies mid-send, so a claim also
/// grows old: after this, the send counts as cut off, and the message as
/// `unconfirmed` (`outbox_note_interrupted`). Long
/// enough for a big message on a slow line to go, short enough that a
/// crash does not leave a reply sitting there for the afternoon.
pub const CLAIM_STALE_MS: i64 = 5 * 60 * 1000;

/// How new a message is that Quit waits for, when no worker has it yet.
const JUST_WRITTEN_MS: i64 = 15 * 1000;

/// Said on a message whose send was cut off (`outbox_note_interrupted`).
const INTERRUPTED: &str = "Mail stopped while it sent this message. Check Sent before you send it again.";

/// The `claimed_at` value of a row that the server took, when the store
/// could not delete the row. A claim with this value never runs out.
pub const SENT_MARK: i64 = i64::MAX;

/// How many times `outbox_record_sent` tries to write, and the first pause.
const RECORD_TRIES: u32 = 4;
const RECORD_PAUSE: std::time::Duration = std::time::Duration::from_millis(50);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxAttachmentMeta {
  pub filename: String,
  pub mime_type: String,
  pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxRow {
  pub id: i64,
  pub account: String,
  #[serde(default)]
  pub thread_id: Option<String>,
  pub recipients: Vec<String>,
  pub subject: String,
  pub to: Vec<String>,
  pub send_at: i64,
  pub attempts: i64,
  #[serde(default)]
  pub last_error: Option<String>,
  pub created_at: i64,
  /// Set once the message has been given up: it stays in the outbox for
  /// the reader to try again or delete, rather than vanishing.
  #[serde(default)]
  pub failed_at: Option<i64>,
  /// The draft this message was written from, discarded once it is sent.
  #[serde(default)]
  pub draft_message_id: Option<String>,
  /// Which provider owns this row ("gmail", "exchange", "outlook"). None means "gmail".
  #[serde(default)]
  pub provider: Option<String>,
  /// Stable RFC Message-ID (or Outlook client send token) for exact dedup and Sent verification.
  #[serde(default)]
  pub rfc_message_id: Option<String>,
  /// True when a send dropped mid-flight and the server answer was lost.
  /// The worker checks Sent before retrying so the message never goes twice.
  #[serde(default)]
  pub unconfirmed: bool,
  /// Lightweight file summaries for rendering attachment tiles while unsent.
  #[serde(default)]
  pub attachments: Vec<OutboxAttachmentMeta>,
  #[serde(default)]
  pub body_text: Option<String>,
  #[serde(default)]
  pub body_html: Option<String>,
}

/// Optional metadata when enqueuing a message into the outbox.
#[derive(Default)]
pub struct OutboxExtra<'a> {
  pub provider: Option<&'a str>,
  pub rfc_message_id: Option<&'a str>,
  pub attachments: Option<&'a [OutboxAttachmentMeta]>,
  pub body_text: Option<&'a str>,
  pub body_html: Option<&'a str>,
}

impl OutboxRow {
  /// "waiting" for its time, "sending" when due, "failed" when given up,
  /// "unconfirmed" when a mid-flight drop needs a Sent check before retry,
  /// "late" when a scheduled message waits for the person (`is_late`),
  /// "stuck" when it is due and has not gone for a while (`is_stuck`).
  pub fn status(&self, now: i64) -> &'static str {
    if self.failed_at.is_some() {
      "failed"
    } else if self.unconfirmed {
      "unconfirmed"
    } else if self.send_at > now {
      "waiting"
    } else if self.is_late(now) {
      "late"
    } else if self.is_stuck(now) {
      "stuck"
    } else {
      "sending"
    }
  }

  /// Due for longer than `STUCK_AFTER_MS`, and the last try at it failed.
  /// It is still tried: the reader is only told that it has not gone.
  pub fn is_stuck(&self, now: i64) -> bool {
    self.failed_at.is_none() && self.last_error.is_some() && now - self.send_at > STUCK_AFTER_MS
  }

  /// A message sent later, more than an hour past its time: not sent
  /// without a question (docs/mail-send-later.md, 4.5). Only a message
  /// that was given a time: an ordinary send waiting for the network has
  /// its time on the moment it was written, and goes when it can.
  pub fn is_late(&self, now: i64) -> bool {
    self.send_at > self.created_at && now - self.send_at > crate::scheduled_sends::LATE_AFTER_MS
  }
}

impl MailDb {
  pub fn outbox_enqueue(
    &self,
    account: &str,
    thread_id: Option<&str>,
    recipients: &[String],
    raw: &str,
    subject: &str,
    to: &[String],
    send_at: Option<i64>,
    draft_message_id: Option<&str>,
  ) -> DbResult<i64> {
    self.outbox_enqueue_with(
      account,
      thread_id,
      recipients,
      raw,
      subject,
      to,
      send_at,
      draft_message_id,
      OutboxExtra::default(),
    )
  }

  #[allow(clippy::too_many_arguments)]
  pub fn outbox_enqueue_with(
    &self,
    account: &str,
    thread_id: Option<&str>,
    recipients: &[String],
    raw: &str,
    subject: &str,
    to: &[String],
    send_at: Option<i64>,
    draft_message_id: Option<&str>,
    extra: OutboxExtra<'_>,
  ) -> DbResult<i64> {
    let conn = self.conn_mut();
    let now = now_ms();
    let attachments_json = extra
      .attachments
      .filter(|list| !list.is_empty())
      .map(serde_json::to_string)
      .transpose()?;
    conn.execute(
      "INSERT INTO outbox (
         account_email, thread_id, recipients_json, raw, subject, to_json, send_at, created_at,
         draft_message_id, provider, rfc_message_id, attachments_json, body_text, body_html
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
      params![
        account,
        thread_id,
        serde_json::to_string(recipients)?,
        raw,
        subject,
        serde_json::to_string(to)?,
        send_at.unwrap_or(now),
        now,
        draft_message_id,
        extra.provider,
        extra.rfc_message_id,
        attachments_json,
        extra.body_text,
        extra.body_html,
      ],
    )?;
    Ok(conn.last_insert_rowid())
  }

  /// Rows whose time has come, oldest first, with their source.
  ///
  /// For the Gmail SMTP worker: only Gmail rows (NULL or 'gmail').
  /// A row that the server took is never in the answer, also if the store
  /// could not record the send (`outbox_record_sent`).
  pub fn outbox_due(&self, account: &str, now: i64) -> DbResult<Vec<(OutboxRow, String)>> {
    self.outbox_due_for(account, None, now, false)
  }

  /// Rows whose time has come for one provider (`None` = Gmail/legacy),
  /// optionally including `unconfirmed` rows so the worker can verify Sent
  /// before retrying.
  pub fn outbox_due_for(
    &self,
    account: &str,
    provider: Option<&str>,
    now: i64,
    include_unconfirmed: bool,
  ) -> DbResult<Vec<(OutboxRow, String)>> {
    self.outbox_retry_unrecorded();
    // Not marked is not due either: a claim that is still there keeps it back.
    if let Err(e) = self.outbox_note_interrupted(account, now) {
      log::warn!("[mail-outbox] could not mark the sends that were cut off: {e}");
    }
    let unrecorded = self.outbox_unrecorded.locked().clone();
    let conn = self.conn_mut();
    // Rows with the sent mark went out. Remove them now if the store lets us.
    if let Err(e) = conn.execute(
      "DELETE FROM outbox WHERE account_email = ?1 AND claimed_at = ?2",
      params![account, SENT_MARK],
    ) {
      log::warn!("[mail-outbox] could not remove sent rows: {e}");
    }
    let provider_clause = match provider {
      Some("gmail") | None => "(provider IS NULL OR provider = 'gmail')",
      Some(_) => "provider = ?4",
    };
    let unconfirmed_clause = if include_unconfirmed { "" } else { " AND unconfirmed = 0" };
    let sql = format!(
      "{OUTBOX_SELECT}, raw FROM outbox
       WHERE account_email = ?1 AND send_at <= ?2 AND failed_at IS NULL
         AND claimed_at IS NULL
         AND NOT (send_at > created_at AND send_at < ?3)
         AND {provider_clause}{unconfirmed_clause}
       ORDER BY send_at, id"
    );
    let late_before = now - crate::scheduled_sends::LATE_AFTER_MS;
    let mut stmt = conn.prepare(&sql)?;
    let mut due: Vec<(OutboxRow, String)> = match provider {
      Some(p) if p != "gmail" => stmt
        .query_map(params![account, now, late_before, p], |r| {
          Ok((read_row(r)?, r.get::<_, String>(OUTBOX_RAW_COL)?))
        })?
        .collect::<Result<_, _>>()?,
      _ => stmt
        .query_map(params![account, now, late_before], |r| {
          Ok((read_row(r)?, r.get::<_, String>(OUTBOX_RAW_COL)?))
        })?
        .collect::<Result<_, _>>()?,
    };
    due.retain(|(row, _)| !unrecorded.contains(&row.id));
    Ok(due)
  }

  /// Mark the messages whose send was cut off, and answer them.
  ///
  /// A claim that grew old means that the app stopped in the middle of the
  /// send. The server may have the message, and nothing here knows. So it is
  /// `unconfirmed`, as after a lost answer: Exchange and Outlook look in Sent
  /// before they send it again, and for Gmail the reader decides.
  pub fn outbox_note_interrupted(&self, account: &str, now: i64) -> DbResult<Vec<OutboxRow>> {
    let conn = self.conn_mut();
    let ids: Vec<i64> = conn
      .prepare(
        "UPDATE outbox SET unconfirmed = 1, last_error = ?3, claimed_at = NULL
         WHERE account_email = ?1 AND claimed_at <= ?2 AND failed_at IS NULL
         RETURNING id",
      )?
      .query_map(params![account, now - CLAIM_STALE_MS, INTERRUPTED], |r| r.get(0))?
      .collect::<Result<_, _>>()?;
    drop(conn);
    if ids.is_empty() {
      return Ok(Vec::new());
    }
    Ok(self.outbox_list(account)?.into_iter().filter(|r| ids.contains(&r.id)).collect())
  }

  /// Atomically claim and return due rows for a JS-driven worker (Exchange or
  /// Outlook), including `unconfirmed` rows so the worker checks Sent first.
  pub fn outbox_take_due(&self, account: &str, provider: &str, now: i64) -> DbResult<Vec<(OutboxRow, String)>> {
    let candidates = self.outbox_due_for(account, Some(provider), now, true)?;
    let mut taken = Vec::with_capacity(candidates.len());
    for (row, raw) in candidates {
      if self.outbox_claim(row.id, now)? {
        taken.push((row, raw));
      }
    }
    Ok(taken)
  }

  /// Mark a row as unconfirmed after a mid-flight network drop and release its
  /// claim. On the next pass, the worker checks Sent before retrying.
  pub fn outbox_mark_unconfirmed(&self, account: &str, id: i64, error: &str) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute(
      "UPDATE outbox SET unconfirmed = 1, last_error = ?3, claimed_at = NULL
       WHERE id = ?1 AND account_email = ?2 AND (claimed_at IS NULL OR claimed_at <> ?4)",
      params![id, account, error, SENT_MARK],
    )?;
    Ok(n > 0)
  }

  /// Clear `unconfirmed` after Sent verification confirms the server does not
  /// have this message. Keeps the current claim so the worker can send now.
  pub fn outbox_clear_unconfirmed(&self, account: &str, id: i64) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute(
      "UPDATE outbox SET unconfirmed = 0, last_error = NULL
       WHERE id = ?1 AND account_email = ?2 AND (claimed_at IS NULL OR claimed_at <> ?3)",
      params![id, account, SENT_MARK],
    )?;
    Ok(n > 0)
  }

  /// True when the local copy already holds a message with this RFC Message-ID.
  pub fn messages_has_rfc_id(&self, account: &str, rfc_message_id: &str) -> DbResult<bool> {
    let wanted = rfc_message_id.trim();
    if wanted.is_empty() {
      return Ok(false);
    }
    let conn = self.conn_mut();
    let found: i64 = conn.query_row(
      "SELECT COUNT(*) FROM messages WHERE account_email = ?1 AND LOWER(TRIM(rfc_message_id)) = LOWER(?2)",
      params![account, wanted],
      |r| r.get(0),
    )?;
    Ok(found > 0)
  }

  /// One message's source, for its words on its page (`outbox_words`).
  pub fn outbox_source(&self, account: &str, id: i64) -> DbResult<Option<String>> {
    let conn = self.conn_mut();
    Ok(
      conn
        .query_row(
          "SELECT raw FROM outbox WHERE account_email = ?1 AND id = ?2",
          params![account, id],
          |r| r.get::<_, String>(0),
        )
        .optional()?,
    )
  }

  /// Every row of a mailbox, without the source, for the list of what is held.
  pub fn outbox_list(&self, account: &str) -> DbResult<Vec<OutboxRow>> {
    let conn = self.conn_mut();
    let mut stmt = conn.prepare(&format!("{OUTBOX_SELECT} FROM outbox WHERE account_email = ?1 ORDER BY send_at, id"))?;
    let rows = stmt.query_map(params![account], read_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
  }

  /// Take this message on, if nobody else has.
  ///
  /// The one thing standing between a reader and a message sent twice.
  /// Two workers can be looking at one store — a second copy of the app,
  /// or the same copy started again over a first that has not gone — and
  /// both used to find the same row due, open their own connection, and
  /// send it. The update is the race: SQLite lets one of them write, and
  /// the other is told it changed nothing and leaves the message alone.
  pub fn outbox_claim(&self, id: i64, now: i64) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute(
      "UPDATE outbox SET claimed_at = ?2
       WHERE id = ?1 AND (claimed_at IS NULL OR claimed_at <= ?3)",
      params![id, now, now - CLAIM_STALE_MS],
    )?;
    Ok(n > 0)
  }

  /// Record that the server took this message, so that it never goes again.
  ///
  /// The send is done. Thus a failed write here is dangerous: the claim on
  /// the row runs out, and another pass sends the message a second time.
  /// This function tries these steps, in this sequence:
  ///
  /// 1. Delete the row. Try again some times, with a short pause.
  /// 2. If the delete fails, set the sent mark on the row. A row with the
  ///    sent mark is never due, and the next pass deletes it.
  /// 3. If the store refuses all writes, keep the id in memory. This store
  ///    then never gives the row again, and each pass tries the write again.
  ///
  /// The answer is an error only after step 3.
  pub fn outbox_record_sent(&self, id: i64) -> DbResult<()> {
    let mut last: Option<DbError> = None;
    for attempt in 0..RECORD_TRIES {
      if attempt > 0 {
        std::thread::sleep(RECORD_PAUSE * attempt);
      }
      match self.outbox_done(id) {
        Ok(()) => {
          self.outbox_unrecorded.locked().remove(&id);
          return Ok(());
        }
        Err(e) => last = Some(e),
      }
      if let Ok(true) = self.outbox_set_sent_mark(id) {
        self.outbox_unrecorded.locked().remove(&id);
        return Ok(());
      }
    }
    self.outbox_unrecorded.locked().insert(id);
    Err(last.unwrap_or_else(|| DbError::BadArgument("outbox id".into())))
  }

  /// Put the sent mark on a row. True if the row was there.
  fn outbox_set_sent_mark(&self, id: i64) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute("UPDATE outbox SET claimed_at = ?2 WHERE id = ?1", params![id, SENT_MARK])?;
    Ok(n > 0)
  }

  /// Try again to record the sends that this store could not record.
  fn outbox_retry_unrecorded(&self) {
    let waiting: Vec<i64> = self.outbox_unrecorded.locked().iter().copied().collect();
    for id in waiting {
      let recorded = self.outbox_done(id).is_ok() || self.outbox_set_sent_mark(id).is_ok();
      if recorded {
        self.outbox_unrecorded.locked().remove(&id);
      }
    }
  }

  pub fn outbox_done(&self, id: i64) -> DbResult<()> {
    let conn = self.conn_mut();
    conn.execute("DELETE FROM outbox WHERE id = ?1", params![id])?;
    Ok(())
  }

  /// One more failed try. True when the message has been given up: it
  /// stays in the outbox, marked failed, with the server's words on it.
  pub fn outbox_failed(&self, id: i64, error: &str, permanent: bool) -> DbResult<bool> {
    let conn = self.conn_mut();
    conn.execute(
      "UPDATE outbox SET attempts = attempts + 1, last_error = ?2, claimed_at = NULL WHERE id = ?1",
      params![id, error],
    )?;
    let attempts: i64 = conn.query_row("SELECT attempts FROM outbox WHERE id = ?1", params![id], |r| r.get(0))?;
    if permanent || attempts >= MAX_ATTEMPTS {
      conn.execute("UPDATE outbox SET failed_at = ?2 WHERE id = ?1", params![id, now_ms()])?;
      return Ok(true);
    }
    Ok(false)
  }

  /// The server could not be reached: these messages keep that as their
  /// last error and release any claim so the next pass tries again. It is
  /// not an attempt, so a network that is down for a day never makes the
  /// app give a message up. Answers the ones that are now stuck
  /// (`OutboxRow::is_stuck`), for the reader to be told.
  pub fn outbox_unreachable(&self, account: &str, ids: &[i64], error: &str, now: i64) -> DbResult<Vec<OutboxRow>> {
    let conn = self.conn_mut();
    for id in ids {
      conn.execute(
        "UPDATE outbox SET last_error = ?3, claimed_at = NULL
         WHERE id = ?1 AND account_email = ?2 AND failed_at IS NULL AND (claimed_at IS NULL OR claimed_at <> ?4)",
        params![id, account, error, SENT_MARK],
      )?;
    }
    drop(conn);
    Ok(self.outbox_list(account)?.into_iter().filter(|r| ids.contains(&r.id) && r.is_stuck(now)).collect())
  }

  pub fn outbox_cancel(&self, account: &str, id: i64) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute("DELETE FROM outbox WHERE id = ?1 AND account_email = ?2", params![id, account])?;
    Ok(n > 0)
  }

  /// Send now — and for a message that was given up, try again from the
  /// start: the failure is cleared and the attempts begin at nought.
  /// For Exchange and Outlook rows that are `unconfirmed`, `unconfirmed` stays
  /// set so the worker verifies Sent before resending. A Gmail row that is
  /// `unconfirmed` does not come here from the button: sent_check.rs looks in
  /// Sent first.
  pub fn outbox_send_now(&self, account: &str, id: i64) -> DbResult<bool> {
    let conn = self.conn_mut();
    let n = conn.execute(
      "UPDATE outbox
       SET send_at = ?3,
           failed_at = NULL,
           attempts = 0,
           last_error = NULL,
           claimed_at = NULL,
           unconfirmed = CASE WHEN provider IS NULL OR provider = 'gmail' THEN 0
                              WHEN claimed_at IS NOT NULL THEN 1 ELSE unconfirmed END
       WHERE id = ?1 AND account_email = ?2 AND (claimed_at IS NULL OR claimed_at <> ?4)",
      params![id, account, now_ms(), SENT_MARK],
    )?;
    Ok(n > 0)
  }

  /// Messages on their way out right now, in every mailbox. Quit waits for
  /// them a short time: one that a worker has taken, and one that was
  /// written to the outbox seconds ago. Not one that waits for its time, for
  /// the network or for the reader.
  pub fn outbox_leaving(&self, now: i64) -> DbResult<i64> {
    let conn = self.conn_mut();
    Ok(conn.query_row(
      "SELECT COUNT(*) FROM outbox
       WHERE failed_at IS NULL AND unconfirmed = 0
         AND ((claimed_at > ?1 AND claimed_at <> ?3)
           OR (claimed_at IS NULL AND last_error IS NULL AND send_at <= ?2 AND created_at > ?4))",
      params![now - CLAIM_STALE_MS, now, SENT_MARK, now - JUST_WRITTEN_MS],
      |r| r.get(0),
    )?)
  }

  /// Messages given a time that is still to come, in every mailbox, and the
  /// first time. For the question on Quit: only this computer sends them.
  pub fn outbox_scheduled_waiting(&self, now: i64) -> DbResult<(i64, Option<i64>)> {
    let conn = self.conn_mut();
    Ok(conn.query_row(
      "SELECT COUNT(*), MIN(send_at) FROM outbox WHERE send_at > created_at AND send_at > ?1 AND failed_at IS NULL",
      params![now],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
  }

  pub fn outbox_count_due(&self, account: &str, now: i64) -> DbResult<i64> {
    let conn = self.conn_mut();
    Ok(conn.query_row(
      // Claimed or not: a message being sent is still one the reader is
      // waiting on, and the count is for them.
      "SELECT COUNT(*) FROM outbox WHERE account_email = ?1 AND send_at <= ?2 AND failed_at IS NULL",
      params![account, now],
      |r| r.get(0),
    )?)
  }
}

const OUTBOX_SELECT: &str = "SELECT id, account_email, thread_id, recipients_json, subject, to_json, send_at, attempts, last_error, created_at, failed_at, draft_message_id, provider, rfc_message_id, unconfirmed, attachments_json, body_text, body_html";
const OUTBOX_RAW_COL: usize = 18;

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxRow> {
  let recipients: String = r.get(3)?;
  let to: String = r.get(5)?;
  let attachments_raw: Option<String> = r.get(15)?;
  let attachments: Vec<OutboxAttachmentMeta> = attachments_raw
    .as_deref()
    .and_then(|s| serde_json::from_str(s).ok())
    .unwrap_or_default();
  Ok(OutboxRow {
    id: r.get(0)?,
    account: r.get(1)?,
    thread_id: r.get(2)?,
    recipients: serde_json::from_str(&recipients).unwrap_or_default(),
    subject: r.get(4)?,
    to: serde_json::from_str(&to).unwrap_or_default(),
    send_at: r.get(6)?,
    attempts: r.get(7)?,
    last_error: r.get(8)?,
    created_at: r.get(9)?,
    failed_at: r.get(10)?,
    draft_message_id: r.get(11)?,
    provider: r.get(12)?,
    rfc_message_id: r.get(13)?,
    unconfirmed: r.get::<_, i64>(14).unwrap_or(0) != 0,
    attachments,
    body_text: r.get(16)?,
    body_html: r.get(17)?,
  })
}

/// What a held message says: its words, its Cc and its Bcc, read from its source.
///
/// Works for both MIME sources (Gmail, Exchange) and JSON send payloads
/// (Outlook).
pub fn outbox_words(raw: &str) -> Value {
  if raw.trim_start().starts_with('{') {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
      let text = parsed.get("body").and_then(|v| v.as_str()).unwrap_or("");
      // With its pictures back in the text: see `mime::html_with_pictures`.
      let files = parsed.get("attachments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
      let with_pictures = |html: &str| {
        files.iter().fold(html.to_string(), |html, a| {
          let text = |name: &str| a.get(name).and_then(|v| v.as_str());
          match (text("contentId"), text("mimeType"), text("contentBase64")) {
            (Some(cid), Some(kind), Some(data)) => {
              let clean: String = data.chars().filter(|c| !c.is_whitespace()).collect();
              crate::mime::put_picture(&html, cid, &format!("data:{kind};base64,{clean}"))
            }
            _ => html,
          }
        })
      };
      let html = parsed.get("html").and_then(|v| v.as_str()).map(&with_pictures);
      let list = |name: &str| -> Vec<String> {
        let items = parsed.get(name).and_then(|v| v.as_array());
        items.map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default()
      };
      // An Outlook message has its signature and its quote put on at the
      // send. They go back beside the words, for Edit to put on.
      let signed = parsed.get("includeSignature").and_then(|v| v.as_bool()) == Some(false);
      return json!({
        "text": text, "html": html, "cc": list("cc"), "bcc": list("bcc"),
        "unsigned": !signed,
        "signatureHtml": parsed.get("signatureHtml").and_then(|v| v.as_str()),
        "appendixHtml": parsed.get("appendixHtml").and_then(|v| v.as_str()).map(&with_pictures),
      });
    }
  }
  let parsed = crate::mime::parse_message(raw.as_bytes());
  let people = |name: &str| -> Vec<String> {
    let list = crate::imap::header(&parsed.headers, name).map(crate::imap::parse_address_list).unwrap_or_default();
    list.into_iter().map(|m| m.email).filter(|e| !e.is_empty()).collect()
  };
  let (cc, bcc) = (people("cc"), people("bcc"));
  let html = parsed.html.map(|html| crate::mime::html_with_pictures(raw.as_bytes(), &html));
  json!({ "text": parsed.text.unwrap_or_default(), "html": html, "cc": cc, "bcc": bcc })
}

/// The files a held message carries, whole, for Unschedule or Edit.
/// Works for both MIME sources (Gmail, Exchange) and JSON payloads (Outlook).
pub fn outbox_attachments(raw: &str) -> Value {
  use base64::Engine;
  if raw.trim_start().starts_with('{') {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
      let files: Vec<Value> = parsed
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|arr| {
          arr
            .iter()
            .filter(|a| a.get("contentId").and_then(|v| v.as_str()).is_none())
            .filter_map(|a| {
              let filename = a.get("filename")?.as_str()?;
              let mime_type = a.get("mimeType").and_then(|v| v.as_str()).unwrap_or("application/octet-stream");
              let content_base64 = a.get("contentBase64")?.as_str()?;
              let clean: String = content_base64.chars().filter(|c| !c.is_whitespace()).collect();
              let size = (clean.len() * 3) / 4;
              Some(json!({
                "filename": filename,
                "mimeType": mime_type,
                "size": size,
                "contentBase64": content_base64,
              }))
            })
            .collect()
        })
        .unwrap_or_default();
      return Value::Array(files);
    }
  }
  let bytes = raw.as_bytes();
  let parsed = crate::mime::parse_message(bytes);
  // A picture in the text goes back with the words, not here as well.
  let html = parsed.html.clone().unwrap_or_default();
  let files: Vec<Value> = parsed
    .attachments
    .iter()
    .filter(|part| !part.content_id.as_deref().is_some_and(|cid| html.contains(&format!("cid:{cid}"))))
    .filter_map(|part| {
      let (data, kind, name) = crate::mime::part_by_section(bytes, &part.section)?;
      Some(json!({
        "filename": name.unwrap_or_else(|| part.filename.clone()),
        "mimeType": kind,
        "size": data.len(),
        "contentBase64": base64::engine::general_purpose::STANDARD.encode(&data),
      }))
    })
    .collect();
  Value::Array(files)
}

pub fn row_json(row: &OutboxRow) -> Value {
  let mut value = serde_json::to_value(row).unwrap_or(json!({}));
  if let Some(map) = value.as_object_mut() {
    map.insert("status".into(), json!(row.status(now_ms())));
  }
  value
}

#[cfg(test)]
mod tests {
  use base64::Engine;

  use super::*;

  #[test]
  fn a_message_the_server_cannot_be_reached_for_is_stuck_after_ten_minutes() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let id = db.outbox_enqueue("vera@example.com", None, &["ann@x.test".into()], "raw", "Plans", &["ann@x.test".into()], None, None).unwrap();
    let unreached = "connection: could not reach smtp.gmail.com:465";

    // A minute in: noted on the message, not said yet.
    let stuck = db.outbox_unreachable("vera@example.com", &[id], unreached, now + 60_000).unwrap();
    assert!(stuck.is_empty());
    let row = db.outbox_list("vera@example.com").unwrap().remove(0);
    assert_eq!(row.last_error.as_deref(), Some(unreached));
    assert_eq!(row.status(now + 60_000), "sending");

    // Past ten minutes: stuck, and said.
    let later = now + STUCK_AFTER_MS + 60_000;
    let stuck = db.outbox_unreachable("vera@example.com", &[id], unreached, later).unwrap();
    assert_eq!(stuck.iter().map(|r| r.id).collect::<Vec<_>>(), vec![id]);
    let row = db.outbox_list("vera@example.com").unwrap().remove(0);
    assert_eq!(row.status(later), "stuck");
    // Not an attempt: a network that is down never makes the app give up.
    assert_eq!(row.attempts, 0);
    assert!(row.failed_at.is_none());
    // Another mailbox's message is not touched.
    assert!(db.outbox_unreachable("other@example.com", &[id], unreached, later).unwrap().is_empty());
  }

  #[test]
  fn a_held_message_says_its_words_and_cc() {
    let raw = "From: Vera <vera@example.com>\r\nTo: ann@x.test\r\nCc: Bo <bo@x.test>\r\nBcc: cy@x.test, Di <di@x.test>\r\nSubject: Later\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGVqIGFsbGU=\r\n--b\r\nContent-Type: text/html; charset=\"UTF-8\"\r\n\r\n<p>Hej alle</p>\r\n--b--\r\n";
    let words = outbox_words(raw);
    assert_eq!(words["text"], "Hej alle");
    assert!(words["html"].as_str().unwrap_or("").contains("<p>Hej alle</p>"));
    assert_eq!(words["cc"], json!(["bo@x.test"]));
    assert_eq!(words["bcc"], json!(["cy@x.test", "di@x.test"]));
    let db = MailDb::open_in_memory().unwrap();
    let id = db.outbox_enqueue("vera@example.com", None, &["ann@x.test".into()], raw, "Later", &["ann@x.test".into()], Some(now_ms() + 60_000), None).unwrap();
    assert_eq!(db.outbox_source("vera@example.com", id).unwrap().as_deref(), Some(raw));
    assert_eq!(db.outbox_source("other@example.com", id).unwrap(), None);
  }

  #[test]
  fn a_held_message_gives_its_files_whole() {
    let raw = concat!(
      "From: Vera <vera@example.com>\r\nTo: ann@x.test\r\nSubject: Later\r\nMIME-Version: 1.0\r\n",
      "Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n",
      "--m\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\nSee the plan.\r\n",
      "--m\r\nContent-Type: text/plain; name=\"plan.txt\"\r\n",
      "Content-Disposition: attachment; filename=\"plan.txt\"\r\n",
      "Content-Transfer-Encoding: base64\r\n\r\nU3RlcCBvbmUu\r\n",
      "--m--\r\n"
    );
    let files = outbox_attachments(raw);
    let files = files.as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["filename"], "plan.txt");
    assert_eq!(files[0]["mimeType"], "text/plain");
    assert_eq!(files[0]["size"], 9);
    // "Step one." in base64.
    assert_eq!(files[0]["contentBase64"], "U3RlcCBvbmUu");
    assert_eq!(outbox_attachments("Subject: none\r\n\r\nJust words.\r\n"), json!([]));
  }

  #[test]
  fn a_held_message_gives_its_pictures_back_in_the_text() {
    // The second is larger than a reader takes into the text. In the
    // composer every picture must be there.
    let big = base64::engine::general_purpose::STANDARD.encode(vec![7u8; 2_000_000]);
    let raw = [
      "From: Vera <vera@example.com>\r\nTo: ann@x.test\r\nSubject: Later\r\nMIME-Version: 1.0\r\n",
      "Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: multipart/related; boundary=\"r\"\r\n\r\n",
      "--r\r\nContent-Type: text/html; charset=\"UTF-8\"\r\n\r\n<p>Look</p><img src=\"cid:p-1\"><img src=\"cid:p-10\">\r\n",
      "--r\r\nContent-Type: image/png; name=\"a.png\"\r\nContent-ID: <p-1>\r\nContent-Disposition: inline; filename=\"a.png\"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC\r\n",
      "--r\r\nContent-Type: image/png; name=\"b.png\"\r\nContent-ID: <p-10>\r\nContent-Disposition: inline; filename=\"b.png\"\r\nContent-Transfer-Encoding: base64\r\n\r\n",
      &big,
      "\r\n--r--\r\n--m\r\nContent-Type: image/png; name=\"c.png\"\r\nContent-Disposition: attachment; filename=\"c.png\"\r\nContent-Transfer-Encoding: base64\r\n\r\nAwQF\r\n--m--\r\n",
    ]
    .concat();
    let words = outbox_words(&raw);
    let html = words["html"].as_str().unwrap();
    assert!(html.contains("\"data:image/png;base64,AAEC\""));
    assert!(html.contains(&format!("\"data:image/png;base64,{big}\"")));
    assert!(!html.contains("cid:"));
    // And not in the strip as well: only the file is there.
    let files = outbox_attachments(&raw);
    let names: Vec<_> = files.as_array().unwrap().iter().map(|f| f["filename"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["c.png"]);

    // The same for a message that waits for Outlook.
    let payload = json!({
      "body": "Look", "html": "<p>Look</p><img src=\"cid:p-1\">",
      "attachments": [
        { "filename": "a.png", "mimeType": "image/png", "contentBase64": "AAEC", "contentId": "p-1" },
        { "filename": "c.png", "mimeType": "image/png", "contentBase64": "AwQF" },
      ],
    })
    .to_string();
    assert_eq!(outbox_words(&payload)["html"], "<p>Look</p><img src=\"data:image/png;base64,AAEC\">");
    assert_eq!(outbox_attachments(&payload).as_array().unwrap().len(), 1);
  }

  /// Outlook puts the signature and the quote on at the send. Edit takes the
  /// message out of the outbox, so it must get them from here.
  #[test]
  fn a_message_for_outlook_says_what_goes_on_at_the_send() {
    let payload = json!({
      "body": "Hi", "html": "<p>Hi</p>", "cc": ["bo@x.test"], "bcc": ["cy@x.test"],
      "includeSignature": true, "signatureHtml": "<p>Vera</p>",
      "appendixHtml": "<blockquote>Before<img src=\"cid:q\"></blockquote>",
      "attachments": [{ "filename": "q.png", "mimeType": "image/png", "contentBase64": "AAEC", "contentId": "q" }],
    });
    let words = outbox_words(&payload.to_string());
    assert_eq!(words["bcc"], json!(["cy@x.test"]));
    assert_eq!(words["unsigned"], true);
    assert_eq!(words["signatureHtml"], "<p>Vera</p>");
    assert_eq!(words["appendixHtml"], "<blockquote>Before<img src=\"data:image/png;base64,AAEC\"></blockquote>");
    let plain = outbox_words(&json!({ "body": "Hi", "includeSignature": false }).to_string());
    assert_eq!(plain["unsigned"], false);
  }

  #[test]
  fn a_held_message_waits_for_its_time_and_a_sent_one_goes() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let later = db
      .outbox_enqueue("vera@example.com", Some("1a"), &["ann@x.test".into()], "raw1", "Later", &["ann@x.test".into()], Some(now + 60_000), None)
      .unwrap();
    let soon = db
      .outbox_enqueue("vera@example.com", None, &["bo@x.test".into()], "raw2", "Now", &["bo@x.test".into()], None, None)
      .unwrap();
    let due = db.outbox_due("vera@example.com", now + 1).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].0.id, soon);
    assert_eq!(due[0].1, "raw2");
    assert_eq!(db.outbox_list("vera@example.com").unwrap().len(), 2);
    assert!(db.outbox_send_now("vera@example.com", later).unwrap());
    assert_eq!(db.outbox_due("vera@example.com", now_ms() + 1).unwrap().len(), 2);
    db.outbox_done(soon).unwrap();
    assert!(!db.outbox_failed(later, "451 try later", false).unwrap());
    assert!(db.outbox_failed(later, "550 no", true).unwrap());
    // Given up, but kept: in the list as failed, no longer due, and a
    // "send now" starts it over.
    let left = db.outbox_list("vera@example.com").unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].status(now_ms()), "failed");
    assert_eq!(left[0].last_error.as_deref(), Some("550 no"));
    assert!(db.outbox_due("vera@example.com", now_ms() + 1).unwrap().is_empty());
    assert!(db.outbox_send_now("vera@example.com", later).unwrap());
    let again = db.outbox_due("vera@example.com", now_ms() + 1).unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].0.attempts, 0);
    assert_eq!(again[0].0.status(now_ms()), "sending");
    assert!(db.outbox_cancel("vera@example.com", later).unwrap());
    assert!(db.outbox_list("vera@example.com").unwrap().is_empty());
  }

  #[test]
  fn a_scheduled_message_seventy_minutes_late_waits_and_an_ordinary_send_goes() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let ordinary = db
      .outbox_enqueue("vera@example.com", None, &["ann@x.test".into()], "raw1", "Now", &["ann@x.test".into()], None, None)
      .unwrap();
    let scheduled = db
      .outbox_enqueue("vera@example.com", None, &["bo@x.test".into()], "raw2", "Later", &["bo@x.test".into()], Some(now + 1_000), None)
      .unwrap();
    // Seventy-one minutes on: the computer was asleep.
    let then = now + 71 * 60_000;
    let due: Vec<i64> = db.outbox_due("vera@example.com", then).unwrap().iter().map(|r| r.0.id).collect();
    assert_eq!(due, vec![ordinary]);
    let rows = db.outbox_list("vera@example.com").unwrap();
    assert_eq!(rows.iter().find(|r| r.id == scheduled).unwrap().status(then), "late");
    // Fifty minutes late still goes.
    let soon = now + 51 * 60_000;
    assert_eq!(db.outbox_due("vera@example.com", soon).unwrap().len(), 2);
    // Send now makes the late one due.
    assert!(db.outbox_send_now("vera@example.com", scheduled).unwrap());
    assert!(db.outbox_due("vera@example.com", now_ms() + 1).unwrap().iter().any(|r| r.0.id == scheduled));
  }

  #[test]
  fn one_message_is_sent_by_one_worker() {
    let db = MailDb::open_in_memory().unwrap();
    let id = db
      .outbox_enqueue("vera@example.com", None, &["ann@x.test".into()], "raw", "Hello", &["ann@x.test".into()], None, None)
      .unwrap();
    // Read after the message is queued: Windows' clock moves in steps of
    // about 15 ms, so a time read before could fall before the message's own
    // and count it as not yet due (CI, 2026-10-30).
    let now = now_ms();

    // Two workers, one message: the first takes it, the second is told it
    // changed nothing and leaves it alone.
    assert!(db.outbox_claim(id, now).unwrap());
    assert!(!db.outbox_claim(id, now).unwrap());
    // And it is no longer offered to the pass that comes next.
    assert!(db.outbox_due("vera@example.com", now).unwrap().is_empty());
    // But the reader is still waiting on it, so it still counts.
    assert_eq!(db.outbox_count_due("vera@example.com", now).unwrap(), 1);

    // A send that failed lets the message go, for the next try.
    assert!(!db.outbox_failed(id, "451 try later", false).unwrap());
    assert_eq!(db.outbox_due("vera@example.com", now_ms()).unwrap().len(), 1);

    // A claim nobody let go of — the process died mid-send — is believed
    // for a while. After that the message may have gone or not, so it is
    // not sent again by itself: Sent is looked at first.
    assert!(db.outbox_claim(id, now).unwrap());
    assert!(db.outbox_due("vera@example.com", now + CLAIM_STALE_MS - 1).unwrap().is_empty());
    assert!(db.outbox_due("vera@example.com", now + CLAIM_STALE_MS).unwrap().is_empty());
    let left = &db.outbox_list("vera@example.com").unwrap()[0];
    assert!(left.unconfirmed && left.last_error.as_deref().is_some_and(|e| e.contains("Check Sent")));
    // The reader looked, and asks for it to go again.
    assert!(db.outbox_send_now("vera@example.com", id).unwrap());
    assert_eq!(db.outbox_due("vera@example.com", now_ms()).unwrap().len(), 1);

    // Sent, and gone.
    db.outbox_done(id).unwrap();
    assert!(db.outbox_list("vera@example.com").unwrap().is_empty());
  }
  const ME: &str = "reader@example.com";

  /// The app stopped in the middle of an Exchange send. The next worker gets
  /// the message with `unconfirmed`, so it looks in Sent before it sends.
  #[test]
  fn a_send_that_was_cut_off_is_checked_before_it_goes_again() {
    let db = MailDb::open_in_memory().unwrap();
    let extra = OutboxExtra { provider: Some("exchange"), rfc_message_id: Some("<cut@example.com>"), ..Default::default() };
    let to = ["friend@example.org".to_string()];
    let id = db.outbox_enqueue_with(ME, None, &to, "raw", "Hello", &[], None, None, extra).unwrap();
    let now = now_ms();
    assert!(!db.outbox_take_due(ME, "exchange", now).unwrap()[0].0.unconfirmed);
    let taken = db.outbox_take_due(ME, "exchange", now + CLAIM_STALE_MS + 1).unwrap();
    assert_eq!(taken.len(), 1);
    assert!(taken[0].0.unconfirmed);
    // Send now, while that try may still be on its way: look first as well.
    db.outbox_clear_unconfirmed(ME, id).unwrap();
    assert!(db.outbox_send_now(ME, id).unwrap());
    assert!(db.outbox_take_due(ME, "exchange", now_ms()).unwrap()[0].0.unconfirmed);
  }

  #[test]
  fn quit_waits_only_for_what_is_on_its_way() {
    let db = MailDb::open_in_memory().unwrap();
    let to = ["bo@example.org".to_string()];
    let now = now_ms();
    assert_eq!(db.outbox_leaving(now).unwrap(), 0);
    let id = db.outbox_enqueue(ME, None, &to, "raw", "Just written", &[], None, None).unwrap();
    assert_eq!(db.outbox_leaving(now_ms()).unwrap(), 1, "written a moment ago");
    assert_eq!(db.outbox_leaving(now + 60_000).unwrap(), 0, "a minute later it waits for something else");
    assert!(db.outbox_claim(id, now + 60_000).unwrap());
    assert_eq!(db.outbox_leaving(now + 60_000).unwrap(), 1, "a worker is sending it");
    db.outbox_mark_unconfirmed(ME, id, "the line went quiet").unwrap();
    assert_eq!(db.outbox_leaving(now + 60_000).unwrap(), 0, "it waits for the reader");
    db.outbox_enqueue(ME, None, &to, "raw", "Later", &[], Some(now + 3_600_000), None).unwrap();
    assert_eq!(db.outbox_leaving(now_ms()).unwrap(), 0, "it waits for its time");
  }

  fn refuse(db: &MailDb, what: &str) {
    db.conn_mut()
      .execute_batch(&format!(
        "CREATE TEMP TRIGGER refuse_{what} BEFORE {what} ON outbox BEGIN SELECT RAISE(FAIL, 'test: the disk is full'); END;"
      ))
      .unwrap();
  }

  fn allow(db: &MailDb, what: &str) {
    db.conn_mut().execute_batch(&format!("DROP TRIGGER temp.refuse_{what};")).unwrap();
  }

  fn claimed_message(db: &MailDb, now: i64) -> i64 {
    let id = db
      .outbox_enqueue(ME, None, &["friend@example.org".into()], "raw", "Hello", &[], None, None)
      .unwrap();
    assert!(db.outbox_claim(id, now).unwrap());
    id
  }

  #[test]
  fn a_sent_message_does_not_go_again_when_the_store_refuses_the_delete() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let id = claimed_message(&db, now);
    refuse(&db, "DELETE");

    // The delete fails, so the row gets the sent mark.
    db.outbox_record_sent(id).unwrap();
    let after_the_claim = now + CLAIM_STALE_MS + 1;
    assert!(db.outbox_due(ME, after_the_claim).unwrap().is_empty());
    assert!(!db.outbox_claim(id, after_the_claim).unwrap());
    assert!(!db.outbox_send_now(ME, id).unwrap(), "Send now does not send it again");

    // When the store lets us, the next pass removes the row.
    allow(&db, "DELETE");
    assert!(db.outbox_due(ME, after_the_claim).unwrap().is_empty());
    assert!(db.outbox_list(ME).unwrap().is_empty());
  }

  #[test]
  fn a_sent_message_does_not_go_again_when_the_store_refuses_every_write() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let id = claimed_message(&db, now);
    let other = db
      .outbox_enqueue(ME, None, &["friend@example.org".into()], "raw2", "Second", &[], None, None)
      .unwrap();
    refuse(&db, "DELETE");
    refuse(&db, "UPDATE");

    assert!(db.outbox_record_sent(id).is_err());
    // The claim runs out, but this store does not give the row again.
    // Other rows still go.
    let after_the_claim = now + CLAIM_STALE_MS + 1;
    let due: Vec<i64> = db.outbox_due(ME, after_the_claim).unwrap().iter().map(|r| r.0.id).collect();
    assert_eq!(due, vec![other]);

    // When the store lets us write, the next pass records the send.
    allow(&db, "DELETE");
    allow(&db, "UPDATE");
    let due: Vec<i64> = db.outbox_due(ME, after_the_claim).unwrap().iter().map(|r| r.0.id).collect();
    assert_eq!(due, vec![other]);
    assert!(db.outbox_unrecorded.locked().is_empty());
    let left: Vec<i64> = db.outbox_list(ME).unwrap().iter().map(|r| r.id).collect();
    assert_eq!(left, vec![other]);
  }

  #[test]
  fn a_sent_message_is_removed_when_the_store_takes_the_write() {
    let db = MailDb::open_in_memory().unwrap();
    let id = claimed_message(&db, now_ms());
    db.outbox_record_sent(id).unwrap();
    assert!(db.outbox_list(ME).unwrap().is_empty());
  }

  #[test]
  fn multi_provider_outbox_isolates_providers_and_preserves_metadata() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let att = vec![OutboxAttachmentMeta {
      filename: "notes.docx".into(),
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document".into(),
      size: 3_600_000,
    }];
    let ex_id = db
      .outbox_enqueue_with(
        ME,
        Some("conv-1"),
        &["friend@example.org".into()],
        "From: reader@example.com\r\nTo: friend@example.org\r\nSubject: Notes\r\n\r\nSee attached.\r\n",
        "Notes",
        &["friend@example.org".into()],
        None,
        None,
        OutboxExtra {
          provider: Some("exchange"),
          rfc_message_id: Some("<ex-1@example.com>"),
          attachments: Some(&att),
          body_text: Some("See attached."),
          body_html: Some("<p>See attached.</p>"),
        },
      )
      .unwrap();
    let ol_payload = json!({
      "account": ME,
      "to": ["friend@example.org"],
      "cc": ["cc@example.org"],
      "subject": "Outlook note",
      "body": "Hello from train",
      "html": "<p>Hello from train</p>",
      "attachments": [{ "filename": "plan.txt", "mimeType": "text/plain", "contentBase64": "U3RlcCBvbmUu" }]
    })
    .to_string();
    let ol_id = db
      .outbox_enqueue_with(
        ME,
        Some("conv-2"),
        &["friend@example.org".into()],
        &ol_payload,
        "Outlook note",
        &["friend@example.org".into()],
        None,
        None,
        OutboxExtra {
          provider: Some("outlook"),
          rfc_message_id: Some("<ol-1@example.com>"),
          attachments: None,
          body_text: Some("Hello from train"),
          body_html: Some("<p>Hello from train</p>"),
        },
      )
      .unwrap();

    // Gmail's due query ignores Exchange and Outlook rows.
    assert!(db.outbox_due(ME, now + 100).unwrap().is_empty());

    // Exchange worker claims only the Exchange row.
    let ex_due = db.outbox_take_due(ME, "exchange", now + 100).unwrap();
    assert_eq!(ex_due.len(), 1);
    assert_eq!(ex_due[0].0.id, ex_id);
    assert_eq!(ex_due[0].0.rfc_message_id.as_deref(), Some("<ex-1@example.com>"));
    assert_eq!(ex_due[0].0.attachments, att);

    // Outlook JSON payload parses words and attachments for Edit.
    let words = outbox_words(&ol_payload);
    assert_eq!(words["text"], "Hello from train");
    assert_eq!(words["cc"], json!(["cc@example.org"]));
    let files = outbox_attachments(&ol_payload);
    assert_eq!(files.as_array().unwrap().len(), 1);
    assert_eq!(files[0]["filename"], "plan.txt");
    assert_eq!(files[0]["size"], 9);

    let ol_due = db.outbox_take_due(ME, "outlook", now + 100).unwrap();
    assert_eq!(ol_due.len(), 1);
    assert_eq!(ol_due[0].0.id, ol_id);
  }

  #[test]
  fn unconfirmed_row_reports_status_and_is_offered_for_sent_verification() {
    let db = MailDb::open_in_memory().unwrap();
    let now = now_ms();
    let id = db
      .outbox_enqueue_with(
        ME,
        Some("conv-9"),
        &["friend@example.org".into()],
        "raw",
        "Report",
        &["friend@example.org".into()],
        None,
        None,
        OutboxExtra {
          provider: Some("exchange"),
          rfc_message_id: Some("<report-9@example.com>"),
          ..Default::default()
        },
      )
      .unwrap();

    assert!(db.outbox_mark_unconfirmed(ME, id, "ews:network: timed out").unwrap());
    let rows = db.outbox_list(ME).unwrap();
    assert_eq!(rows[0].status(now + 1000), "unconfirmed");
    assert!(rows[0].unconfirmed);

    // Worker takes unconfirmed rows so it can verify Sent before retrying.
    let taken = db.outbox_take_due(ME, "exchange", now + 1000).unwrap();
    assert_eq!(taken.len(), 1);
    assert!(taken[0].0.unconfirmed);

    assert!(db.outbox_clear_unconfirmed(ME, id).unwrap());
    let rows = db.outbox_list(ME).unwrap();
    assert!(!rows[0].unconfirmed);
    assert_eq!(rows[0].status(now + 1000), "sending");
  }
}
