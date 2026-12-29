//! A fetched message as a row, with its labels.

use super::*;

pub(super) fn fetch_items() -> String {
  format!(
    "UID FLAGS X-GM-MSGID X-GM-THRID X-GM-LABELS MODSEQ RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER.FIELDS ({HEADER_FIELDS})] BODY.PEEK[TEXT]<0.{SNIPPET_BYTES}>"
  )
}

/// A fetched message as a row. None when Gmail's ids are missing, which
/// means the reply was not a message.
pub(crate) fn row_from(f: &Fetched, folder: &SyncFolder) -> Option<MessageRow> {
  let uid = f.uid()?;
  let msgid = f.get("X-GM-MSGID").and_then(Item::as_u64)?;
  let thrid = f.get("X-GM-THRID").and_then(Item::as_u64).unwrap_or(msgid);
  let flags = f.flags();
  let mut labels = labels_from(f, &flags);
  if let Some(l) = folder.inject {
    if !labels.iter().any(|x| x == l) {
      labels.push(l.into());
    }
  }
  let header_block = f.body_section("BODY[HEADER").and_then(Item::as_bytes).unwrap_or_default();
  let headers = imap::parse_headers(&header_block);
  let from = imap::header(&headers, "from").map(imap::parse_address_list).unwrap_or_default();
  let addresses = |name: &str| -> Vec<Address> {
    imap::header(&headers, name)
      .map(imap::parse_address_list)
      .unwrap_or_default()
      .into_iter()
      .map(|m| Address { name: m.name, email: m.email })
      .collect()
  };
  let content_type = imap::header(&headers, "content-type").unwrap_or("text/plain").to_string();
  let cte = imap::header(&headers, "content-transfer-encoding").unwrap_or("7bit").to_string();
  let text = f.body_section("BODY[TEXT]").and_then(Item::as_bytes).unwrap_or_default();
  let snippet = imap::snippet_from_body(&text, &content_type, &cte, SNIPPET_CHARS);
  let sent_at = f
    .get("INTERNALDATE")
    .and_then(Item::as_str)
    .and_then(|s| imap::parse_internal_date(&s))
    .unwrap_or_else(crate::db::now_ms);
  let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
  Some(MessageRow {
    message_id: format!("{msgid:x}"),
    thread_id: format!("{thrid:x}"),
    folder: folder.logical.clone(),
    uid: Some(uid as i64),
    modseq: f.get("MODSEQ").and_then(Item::as_u64).map(|m| m as i64),
    rfc_message_id: imap::header(&headers, "message-id").map(str::to_string),
    in_reply_to: imap::header(&headers, "in-reply-to").map(str::to_string),
    references: imap::header(&headers, "references").map(str::to_string),
    from_name: from.first().map(|m| m.name.clone()).unwrap_or_default(),
    from_email: from.first().map(|m| m.email.clone()).unwrap_or_default(),
    to: addresses("to"),
    cc: addresses("cc"),
    bcc: addresses("bcc"),
    reply_to: Some(reply_to_of(&headers)),
    subject: imap::header(&headers, "subject").map(imap::decode_encoded_words).unwrap_or_default(),
    snippet,
    sent_at,
    size_estimate: f.get("RFC822.SIZE").and_then(Item::as_u64).map(|n| n as i64),
    has_attachments: mime == "multipart/mixed",
    unread: !flags.iter().any(|x| x.eq_ignore_ascii_case("\\Seen")),
    starred: flags.iter().any(|x| x.eq_ignore_ascii_case("\\Flagged")),
    is_draft: is_draft_by(&labels),
    labels,
  })
}

/// The addresses in Reply-To. Only real ones: a header with words and no
/// address must not take the sender's place.
pub(super) fn reply_to_of(headers: &[(String, String)]) -> Vec<Address> {
  imap::header(headers, "reply-to")
    .map(imap::parse_address_list)
    .unwrap_or_default()
    .into_iter()
    .filter(|m| m.email.contains('@'))
    .map(|m| Address { name: m.name, email: m.email })
    .collect()
}

/// Whether a Gmail message is a draft, from its labels.
///
/// The label, not the `\Draft` flag alone. Gmail's IMAP side names a draft
/// with the `\Draft` label in X-GM-LABELS, and in All Mail it does not
/// send the flag. With the flag alone no Gmail draft was a draft to the
/// store: Drafts listed it (that list reads the label), but the thread
/// showed it as a sent message and the composer never got it back.
/// `labels_from` adds the label when the flag is there, so this is true
/// for a draft named by either one.
pub fn is_draft_by(labels: &[String]) -> bool {
  labels.iter().any(|l| l == DRAFT)
}

/// Gmail's labels as the store names them. System labels map to the
/// constants; the rest keep their name, decoded from modified UTF-7.
pub fn labels_from(f: &Fetched, flags: &[String]) -> Vec<String> {
  let mut out: Vec<String> = f
    .get("X-GM-LABELS")
    .map(|l| l.as_list().iter().filter_map(Item::as_str).collect::<Vec<_>>())
    .unwrap_or_default()
    .iter()
    .filter_map(|raw| map_label(raw))
    .collect();
  if flags.iter().any(|x| x.eq_ignore_ascii_case("\\Flagged")) && !out.iter().any(|l| l == STARRED) {
    out.push(STARRED.into());
  }
  if flags.iter().any(|x| x.eq_ignore_ascii_case("\\Draft")) && !out.iter().any(|l| l == DRAFT) {
    out.push(DRAFT.into());
  }
  out
}

pub fn map_label(raw: &str) -> Option<String> {
  let lower = raw.to_ascii_lowercase();
  Some(match lower.as_str() {
    "\\inbox" => INBOX.into(),
    "\\sent" => SENT.into(),
    "\\starred" => STARRED.into(),
    "\\important" => IMPORTANT.into(),
    "\\draft" | "\\drafts" => DRAFT.into(),
    "\\trash" => TRASH.into(),
    "\\spam" | "\\junk" => SPAM.into(),
    "\\all" | "\\muted" => return None,
    _ => imap::decode_modified_utf7(raw),
  })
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
pub(super) fn keep_bodies(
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
        .words
        .iter()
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
