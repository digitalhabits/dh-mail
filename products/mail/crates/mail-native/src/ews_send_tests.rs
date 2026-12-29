//! Tests for ews_send.rs, against the fake server in ews_fixtures.rs.

use std::sync::Arc;

use base64::Engine;

use super::*;
use crate::ews_fixtures::{self as fx, Handler};

fn run<T>(future: impl std::future::Future<Output = T>) -> T {
  tauri::async_runtime::block_on(future)
}

fn mime() -> String {
  base64::engine::general_purpose::STANDARD.encode(fx::raw_message(1).as_bytes())
}

#[test]
fn the_send_request_sends_and_saves_a_copy() {
  let xml = send_request(&mime(), &["hidden@example.com".into()]).unwrap();
  assert!(xml.contains(r#"MessageDisposition="SendAndSaveCopy""#), "{xml}");
  assert!(xml.contains(r#"<SavedItemFolderId><t:DistinguishedFolderId Id="sentitems"></t:DistinguishedFolderId></SavedItemFolderId>"#), "{xml}");
  assert!(xml.contains(r#"<t:MimeContent CharacterSet="UTF-8">"#), "{xml}");
  assert!(
    xml.contains("<t:BccRecipients><t:Mailbox><t:EmailAddress>hidden@example.com</t:EmailAddress></t:Mailbox></t:BccRecipients>"),
    "{xml}"
  );
}

#[test]
fn no_bcc_no_bcc_element() {
  let xml = send_request(&mime(), &[" ".into()]).unwrap();
  assert!(!xml.contains("BccRecipients"), "{xml}");
}

#[test]
fn an_empty_or_too_large_message_is_not_sent() {
  assert!(matches!(send_request("", &[]), Err(EwsError::Invalid(_))));
  let huge = "A".repeat(MAX_MIME_BASE64 + 4);
  assert!(matches!(send_request(&huge, &[]), Err(EwsError::Invalid(_))));
}

#[test]
fn a_send_goes_to_the_strict_server_once() {
  let handler: Handler = Arc::new(|operation, body| match operation {
    "CreateItem" if body.contains(&mime()) => (200, fx::create_answer(None)),
    _ => (500, fx::fault("ErrorInvalidRequest", "The request is invalid.")),
  });
  let server = fx::serve(handler);
  let sent = run(send(&fx::client(&server.url), &mime(), &[])).unwrap();
  assert!(sent.sent);
  assert_eq!(server.requests.lock().unwrap().len(), 1);
}

#[test]
fn pictures_and_files_reach_the_server_as_they_were_built() {
  let raw = concat!(
    "From: a@example.com\r\nTo: b@example.com\r\nSubject: Plan\r\nMIME-Version: 1.0\r\n",
    "Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: multipart/related; boundary=\"r\"\r\n\r\n",
    "--r\r\nContent-Type: text/html; charset=\"UTF-8\"\r\n\r\n<img src=\"cid:p-1\">\r\n",
    "--r\r\nContent-Type: image/png\r\nContent-ID: <p-1>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC\r\n--r--\r\n",
    "--m\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename=\"c.png\"\r\nContent-Transfer-Encoding: base64\r\n\r\nAwQF\r\n--m--\r\n"
  );
  let content = base64::engine::general_purpose::STANDARD.encode(raw);
  let answer = fx::create_answer(None);
  let handler: Handler = Arc::new(move |_, _| (200, answer.clone()));
  let server = fx::serve(handler);
  assert!(run(send(&fx::client(&server.url), &content, &[])).unwrap().sent);
  let requests = server.requests.lock().unwrap();
  let request = format!("{:?}", requests[0]);
  assert!(request.contains(&content), "the message is in MimeContent, byte for byte");
}

#[test]
fn a_refused_send_is_an_error() {
  let handler: Handler = Arc::new(|_, _| {
    let message = fx::error("CreateItem", "ErrorQuotaExceeded", "The mailbox quota has been exceeded.");
    (200, fx::response("CreateItem", &[message]))
  });
  let server = fx::serve(handler);
  let err = run(send(&fx::client(&server.url), &mime(), &[])).unwrap_err();
  assert!(err.to_string().starts_with("ews:fault: ErrorQuotaExceeded"), "{err}");
}

#[test]
fn a_draft_is_saved_into_drafts_with_the_unsent_flag() {
  let xml = save_draft_request(&mime(), &[]).unwrap();
  assert!(xml.contains(r#"MessageDisposition="SaveOnly""#), "{xml}");
  assert!(xml.contains(r#"<t:DistinguishedFolderId Id="drafts"></t:DistinguishedFolderId>"#), "{xml}");
  assert!(
    xml.contains(r#"<t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x0E07" PropertyType="Integer"/><t:Value>9</t:Value></t:ExtendedProperty>"#),
    "{xml}"
  );
}

#[test]
fn a_draft_is_never_deleted_hard() {
  let soft = delete_draft_request(&fx::item_id(1), false).unwrap();
  assert!(soft.contains(r#"DeleteType="SoftDelete""#), "{soft}");
  let discard = delete_draft_request(&fx::item_id(1), true).unwrap();
  assert!(discard.contains(r#"DeleteType="MoveToDeletedItems""#), "{discard}");
  assert!(!soft.contains("HardDelete") && !discard.contains("HardDelete"));
  assert!(matches!(delete_draft_request(" ", false), Err(EwsError::Invalid(_))));
}

#[test]
fn a_new_version_is_saved_and_then_the_old_one_goes() {
  let handler: Handler = Arc::new(|operation, body| match operation {
    "CreateItem" => (200, fx::create_answer(Some(20))),
    "DeleteItem" if body.contains(&fx::item_id(10)) && body.contains("SoftDelete") => (200, fx::delete_answer(&[true])),
    _ => (500, fx::fault("ErrorInvalidRequest", "The request is invalid.")),
  });
  let server = fx::serve(handler);
  let saved = run(save_draft(&fx::client(&server.url), &mime(), &[], Some(&fx::item_id(10)))).unwrap();
  assert_eq!(saved.item_id, fx::item_id(20));
  assert!(!saved.old_left);
  let requests = server.requests.lock().unwrap();
  assert_eq!(requests.len(), 2);
  assert!(requests[0].contains("<CreateItem") && requests[1].contains("<DeleteItem"));
}

/// Before, the old version was only written to the log, and stayed for good.
#[test]
fn an_old_version_the_server_keeps_is_said_to_be_left() {
  let handler: Handler = Arc::new(|operation, _| match operation {
    "CreateItem" => (200, fx::create_answer(Some(20))),
    _ => (500, fx::fault("ErrorServerBusy", "The server cannot service this request right now.")),
  });
  let server = fx::serve(handler);
  let saved = run(save_draft(&fx::client(&server.url), &mime(), &[], Some(&fx::item_id(10)))).unwrap();
  assert_eq!(saved.item_id, fx::item_id(20));
  assert!(saved.old_left);
}

#[test]
fn a_failed_save_keeps_the_old_version() {
  let handler: Handler = Arc::new(|_, _| (500, fx::fault("ErrorServerBusy", "The server cannot service this request right now.")));
  let server = fx::serve(handler);
  assert!(run(save_draft(&fx::client(&server.url), &mime(), &[], Some(&fx::item_id(10)))).is_err());
  let requests = server.requests.lock().unwrap();
  assert!(requests.iter().all(|r| !r.contains("<DeleteItem")));
}

#[test]
fn a_draft_already_gone_is_deleted() {
  let handler: Handler = Arc::new(|_, _| (200, fx::delete_answer(&[false])));
  let server = fx::serve(handler);
  assert!(run(delete_draft(&fx::client(&server.url), &fx::item_id(3), true)).is_ok());
}

#[test]
fn find_sent_by_message_id_builds_valid_sentitems_restriction() {
  let xml = find_sent_by_message_id_request("<abc123@example.com>").unwrap();
  assert!(xml.contains(r#"<t:DistinguishedFolderId Id="sentitems""#), "{xml}");
  assert!(xml.contains(r#"FieldURI="message:InternetMessageId""#), "{xml}");
  assert!(xml.contains(r#"Value="&lt;abc123@example.com&gt;""#), "{xml}");
  assert!(matches!(find_sent_by_message_id_request("   "), Err(EwsError::Invalid(_))));
}

#[test]
fn find_sent_by_message_id_detects_sent_copy_or_absence() {
  let found_xml = concat!(
    r#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">"#,
    r#"<s:Header><t:ServerVersionInfo MajorVersion="15" MinorVersion="2"/></s:Header>"#,
    r#"<s:Body><m:FindItemResponse>"#,
    r#"<m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>"#,
    r#"<m:RootFolder IncludesLastItemInRange="true"><t:Items><t:Message><t:ItemId Id="sent-item-42" ChangeKey="ck1"/></t:Message></t:Items></m:RootFolder>"#,
    r#"</m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse></s:Body></s:Envelope>"#
  );
  let empty_xml = concat!(
    r#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">"#,
    r#"<s:Header><t:ServerVersionInfo MajorVersion="15" MinorVersion="2"/></s:Header>"#,
    r#"<s:Body><m:FindItemResponse>"#,
    r#"<m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>"#,
    r#"<m:RootFolder IncludesLastItemInRange="true"><t:Items/></m:RootFolder>"#,
    r#"</m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse></s:Body></s:Envelope>"#
  );
  let handler: Handler = Arc::new(move |op, body| match op {
    "FindItem" if body.contains("already-sent@example.com") => (200, found_xml.to_string()),
    "FindItem" => (200, empty_xml.to_string()),
    _ => (500, fx::fault("ErrorInvalidRequest", "unexpected")),
  });
  let server = fx::serve(handler);
  let client = fx::client(&server.url);
  assert_eq!(
    run(find_sent_by_message_id(&client, "<already-sent@example.com>")).unwrap(),
    Some("sent-item-42".into())
  );
  assert_eq!(
    run(find_sent_by_message_id(&client, "<never-sent@example.com>")).unwrap(),
    None
  );
}
