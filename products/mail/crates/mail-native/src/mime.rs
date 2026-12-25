//! A message's body, read out of its raw MIME.
//!
//! The thread view needs four things from a message: its plain text, its
//! HTML, the pictures the HTML refers to by cid, and the list of files
//! attached. The IMAP worker fetches the raw message once; this reads
//! those four out of it, and names every file by the IMAP section it sits
//! in, so the file's bytes can be fetched on their own later. Nothing here
//! touches the network.
//!
//! The text can stand in more than one part: words, a file, and words
//! below the file. All of them are the message, in their order; see
//! `BodyPicker`. A text/plain and a text/html part that say the same are one
//! of these, not two. An image with a Content-ID the HTML refers to is an inline
//! picture, everything else with a name or an attachment disposition is a
//! file. An unnamed calendar part is a file called invite.ics.

use std::collections::HashMap;

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::imap::{decode_charset, decode_encoded_words, header, parse_headers, qp_decode};

/// A file in the message, by the section it can be fetched from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PartInfo {
  /// IMAP section, e.g. "2" or "1.2". Fetch with BODY.PEEK[section].
  pub section: String,
  pub filename: String,
  pub mime_type: String,
  /// Decoded size in bytes, estimated from the encoded length.
  pub size: usize,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content_id: Option<String>,
  /// A calendar invite's own text, kept with the body so the invite card
  /// draws at once. It waited for the file to be fetched from the server,
  /// a few seconds on every first open (2026-10-19). Only small invites.
  #[serde(skip_serializing_if = "Option::is_none", default)]
  pub text: Option<String>,
}

/// The largest invite whose text is kept with the body. An invite is a
/// few kilobytes; a calendar export is not an invite.
const MAX_CALENDAR_BYTES: usize = 256_000;

#[derive(Debug, Clone, Default)]
pub struct ParsedMessage {
  pub headers: Vec<(String, String)>,
  pub text: Option<String>,
  pub html: Option<String>,
  /// cid → data: URI.
  pub inline_images: HashMap<String, String>,
  pub attachments: Vec<PartInfo>,
}

/// The largest picture inlined as a data URI, and the most per message.
/// Beyond these a picture is listed as a file instead.
const MAX_INLINE_IMAGE_BYTES: usize = 1_500_000;
const MAX_INLINE_TOTAL_BYTES: usize = 5_000_000;
/// The Gmail path capped text at this; the view never shows more.
const MAX_TEXT_CHARS: usize = 20_000;
/// As long as a text part may be (`MAX_TEXT_PART_BYTES`). It was 500,000, and
/// the HTML of a longer message was dropped: the reader got the plain text, or
/// nothing at all.
const MAX_HTML_CHARS: usize = MAX_TEXT_PART_BYTES;

struct Part<'a> {
  section: String,
  /// The multipart/alternative that it stands in: see `BodyPicker`.
  alternative: Option<String>,
  headers: Vec<(String, String)>,
  body: &'a [u8],
}

pub fn parse_message(raw: &[u8]) -> ParsedMessage {
  let (head, body) = split_head(raw);
  let headers = parse_headers(head);
  let mut out = ParsedMessage { headers: headers.clone(), ..Default::default() };
  let mut leaves: Vec<Part<'_>> = Vec::new();
  collect_leaves(&headers, body, "", None, &mut leaves, 0);

  // Text and HTML first, so the pictures can be checked against the HTML.
  //
  // An HTML part that carries a file name but is not marked as an
  // attachment is still the message: some senders name their one HTML
  // part "attachment.html" and mean it as the body, and every other
  // reader shows it as one. Only "Content-Disposition: attachment" makes
  // it a file. A named text/plain part stays a file: a .txt sent along.
  let mut picker = BodyPicker::default();
  for part in &leaves {
    let (kind, _) = content_type(&part.headers);
    let named = filename_of(&part.headers).is_some();
    let is_file = disposition_of(&part.headers) == "attachment";
    picker.see(&part.section, if is_file { "" } else { &kind }, named, part.alternative.as_deref());
  }
  let (text, html) = join_bodies(&picker.pieces, |section| {
    let part = leaves.iter().find(|p| p.section == section)?;
    Some(decode_text(part, &content_type(&part.headers).1))
  });
  out.text = text;
  out.html = html;

  let html_ref = out.html.clone().unwrap_or_default();
  let mut inline_total = 0usize;
  for part in &leaves {
    let (kind, params) = content_type(&part.headers);
    let filename = filename_of(&part.headers);
    let disposition = disposition_of(&part.headers);
    let content_id = header(&part.headers, "content-id").map(|c| c.trim().trim_matches(|ch| ch == '<' || ch == '>').to_string());
    if picker.took(&part.section) {
      continue;
    }
    if kind.starts_with("multipart/") {
      continue;
    }
    // A picture the HTML asks for by cid. One marked inline that the HTML
    // does not ask for has no place in the text: it is listed as a file.
    if kind.starts_with("image/") {
      if let Some(cid) = &content_id {
        if asks_for(&html_ref, cid) && disposition != "attachment" {
          let bytes = decode_bytes(part);
          if bytes.len() <= MAX_INLINE_IMAGE_BYTES && inline_total + bytes.len() <= MAX_INLINE_TOTAL_BYTES {
            inline_total += bytes.len();
            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
            out.inline_images.insert(cid.clone(), format!("data:{kind};base64,{data}"));
            continue;
          }
        }
      }
    }
    let is_calendar = kind == "text/calendar" || kind == "application/ics";
    let name = match filename {
      Some(name) => name,
      None if is_calendar => "invite.ics".to_string(),
      None if disposition == "attachment" || !kind.starts_with("text/") => default_name(&kind),
      None => continue,
    };
    let size = decoded_size(part);
    let text = (is_calendar && size <= MAX_CALENDAR_BYTES).then(|| {
      let charset = params.get("charset").map(String::as_str).unwrap_or("utf-8");
      decode_charset(&decode_bytes(part), charset)
    });
    out.attachments.push(PartInfo {
      section: part.section.clone(),
      filename: name,
      mime_type: if kind.is_empty() { "application/octet-stream".into() } else { kind },
      size,
      content_id,
      text,
    });
  }
  out
}

/// One piece of a message's words: a part, or the parts of one
/// multipart/alternative, which say the same thing in text and in HTML.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BodyPiece {
  /// Sections. More than one when files stand between them: Apple Mail
  /// writes alternative(text, mixed(html, pdf, html)).
  pub text: Vec<String>,
  pub html: Vec<String>,
  alternative: Option<String>,
}

/// Which parts are the message's words, told the leaves in their order.
#[derive(Default)]
struct BodyPicker {
  pieces: Vec<BodyPiece>,
  /// The leaf before this one was a text/plain piece on its own.
  after_lone_text: bool,
  has_html: bool,
}

impl BodyPicker {
  fn see(&mut self, section: &str, kind: &str, named: bool, alternative: Option<&str>) {
    let after_lone_text = std::mem::take(&mut self.after_lone_text);
    let is_html = kind == "text/html" && !(named && self.has_html);
    let is_text = kind == "text/plain" && !named;
    if !is_html && !is_text {
      return;
    }
    self.has_html |= is_html;
    // The same alternative, or a text with its HTML right after it. Some
    // senders put those two side by side with no multipart/alternative.
    let same = match self.pieces.last() {
      Some(last) if alternative.is_some() => last.alternative.as_deref() == alternative,
      Some(_) => is_html && after_lone_text,
      None => false,
    };
    if !same {
      self.pieces.push(BodyPiece { alternative: alternative.map(str::to_string), ..Default::default() });
    }
    let piece = self.pieces.last_mut().expect("a piece is there");
    if is_html { &mut piece.html } else { &mut piece.text }.push(section.to_string());
    self.after_lone_text = is_text && alternative.is_none();
  }

  fn took(&self, section: &str) -> bool {
    self.pieces.iter().any(|p| p.text.iter().chain(&p.html).any(|s| s == section))
  }
}

/// Whether the HTML shows the picture with this Content-ID. The case and the
/// percent signs can differ between the two.
fn asks_for(html: &str, cid: &str) -> bool {
  if html.contains(&format!("cid:{cid}")) {
    return true;
  }
  let html = html.to_ascii_lowercase();
  let cid = cid.to_ascii_lowercase();
  html.contains(&format!("cid:{cid}")) || html.contains(&format!("cid:{}", cid.replace('@', "%40").replace(' ', "%20")))
}

/// The message's text and its HTML, from its pieces in their order.
fn join_bodies(pieces: &[BodyPiece], read: impl Fn(&str) -> Option<String>) -> (Option<String>, Option<String>) {
  let plain_of = |html: &str| crate::messages::strip_html(html).split_whitespace().collect::<Vec<_>>().join(" ");
  let mut texts: Vec<String> = Vec::new();
  // Each with whether it was HTML: words of a text piece are made into it.
  let mut htmls: Vec<(String, bool)> = Vec::new();
  for piece in pieces {
    let text: Vec<String> = piece.text.iter().filter_map(|s| read(s)).collect();
    let mut html: Vec<String> = piece.html.iter().filter_map(|s| read(s)).collect();
    // Two that say the same are two versions of one, not two pieces.
    html.dedup_by(|b, a| plain_of(a) == plain_of(b));
    if text.is_empty() {
      texts.extend(html.iter().map(|h| plain_of(h)));
    } else {
      texts.extend(text.iter().cloned());
    }
    if html.is_empty() {
      htmls.extend(text.iter().filter(|t| !t.trim().is_empty()).map(|t| (text_as_html(t), false)));
    } else {
      htmls.extend(html.into_iter().map(|h| (h, true)));
    }
  }
  let text = match texts.len() {
    0 => None,
    1 => texts.pop(),
    _ => Some(texts.iter().map(|t| t.trim()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n")),
  };
  let html = htmls.iter().any(|(_, was_html)| *was_html).then(|| {
    if htmls.len() == 1 {
      return htmls.remove(0).0;
    }
    let last = htmls.len() - 1;
    htmls
      .iter()
      .enumerate()
      .map(|(i, (h, _))| without_page_tags(h, i > 0, i < last))
      .collect::<Vec<_>>()
      .join("\n<br>\n")
  });
  (
    text.map(|t| cap(t, MAX_TEXT_CHARS)),
    html.map(|h| if h.len() > MAX_HTML_CHARS { String::new() } else { h }),
  )
}

fn text_as_html(text: &str) -> String {
  let safe = text.trim().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
  format!("<div>{}</div>", safe.replace("\r\n", "\n").replace('\n', "<br>"))
}

/// HTML without the tags of a whole page, so that pages can stand after each
/// other: a `</html>` in the middle, or a second `<body>`, ends nothing.
fn without_page_tags(html: &str, drop_open: bool, drop_close: bool) -> String {
  let mut out = String::with_capacity(html.len());
  let mut rest = html;
  while let Some(at) = rest.find('<') {
    out.push_str(&rest[..at]);
    rest = &rest[at..];
    let name: String = rest[1..]
      .chars()
      .take_while(|c| c.is_ascii_alphabetic() || *c == '/' || *c == '!')
      .collect::<String>()
      .to_ascii_lowercase();
    let drop = match name.as_str() {
      "html" | "body" | "head" | "!doctype" => drop_open,
      "/head" => drop_open,
      "/html" | "/body" => drop_close,
      _ => false,
    };
    match (drop, rest.find('>')) {
      (true, Some(end)) => rest = &rest[end + 1..],
      _ => {
        out.push('<');
        rest = &rest[1..];
      }
    }
  }
  out.push_str(rest);
  out
}

/// The header block and the body of a message or part.
fn split_head(raw: &[u8]) -> (&[u8], &[u8]) {
  if let Some(i) = find(raw, b"\r\n\r\n") {
    return (&raw[..i], &raw[i + 4..]);
  }
  if let Some(i) = find(raw, b"\n\n") {
    return (&raw[..i], &raw[i + 2..]);
  }
  (raw, &[])
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  if needle.is_empty() || haystack.len() < needle.len() {
    return None;
  }
  haystack.windows(needle.len()).position(|w| w == needle)
}

/// Walk the multipart tree, numbering sections the IMAP way.
fn collect_leaves<'a>(
  headers: &[(String, String)],
  body: &'a [u8],
  section: &str,
  alternative: Option<&str>,
  out: &mut Vec<Part<'a>>,
  depth: usize,
) {
  let (kind, params) = content_type(headers);
  let alternative = alternative.or((kind == "multipart/alternative").then_some(section));
  let of_alternative = alternative.map(str::to_string);
  if kind.starts_with("multipart/") && depth < 8 {
    let Some(boundary) = params.get("boundary") else {
      out.push(Part { section: leaf_section(section), alternative: of_alternative, headers: headers.to_vec(), body });
      return;
    };
    let children = split_multipart(body, boundary);
    if children.is_empty() {
      out.push(Part { section: leaf_section(section), alternative: of_alternative, headers: headers.to_vec(), body });
      return;
    }
    for (i, child) in children.iter().enumerate() {
      let child_section = if section.is_empty() { format!("{}", i + 1) } else { format!("{section}.{}", i + 1) };
      let (head, child_body) = split_head(child);
      let child_headers = parse_headers(head);
      let (child_kind, _) = content_type(&child_headers);
      if child_kind == "message/rfc822" && filename_of(&child_headers).is_none() {
        // An attached message: a file, named from its subject.
        let (inner_head, _) = split_head(child_body);
        let inner = parse_headers(inner_head);
        let subject = header(&inner, "subject").map(decode_encoded_words).unwrap_or_default();
        let mut named = child_headers.clone();
        named.push(("content-disposition".into(), format!("attachment; filename=\"{}.eml\"", if subject.is_empty() { "message".into() } else { subject })));
        out.push(Part { section: child_section, alternative: of_alternative.clone(), headers: named, body: child_body });
        continue;
      }
      collect_leaves(&child_headers, child_body, &child_section, alternative, out, depth + 1);
    }
    return;
  }
  out.push(Part { section: leaf_section(section), alternative: of_alternative, headers: headers.to_vec(), body });
}

/// A non-multipart message's one part is section 1.
fn leaf_section(section: &str) -> String {
  if section.is_empty() { "1".into() } else { section.into() }
}

fn split_multipart<'a>(body: &'a [u8], boundary: &str) -> Vec<&'a [u8]> {
  let marker = format!("--{boundary}");
  let mut parts = Vec::new();
  let mut pos = 0;
  let mut current_start: Option<usize> = None;
  while let Some(rel) = find(&body[pos..], marker.as_bytes()) {
    let at = pos + rel;
    // A marker starts a line.
    let at_line_start = at == 0 || body[at - 1] == b'\n';
    if !at_line_start {
      pos = at + marker.len();
      continue;
    }
    if let Some(start) = current_start {
      let mut end = at;
      if end > start && body[end - 1] == b'\n' {
        end -= 1;
      }
      if end > start && body[end - 1] == b'\r' {
        end -= 1;
      }
      parts.push(&body[start..end]);
    }
    let after = at + marker.len();
    if body[after..].starts_with(b"--") {
      current_start = None;
      break;
    }
    let mut next = after;
    while next < body.len() && (body[next] == b' ' || body[next] == b'\t') {
      next += 1;
    }
    if body[next..].starts_with(b"\r\n") {
      next += 2;
    } else if body[next..].starts_with(b"\n") {
      next += 1;
    }
    current_start = Some(next);
    pos = next;
  }
  if let Some(start) = current_start {
    parts.push(&body[start..]);
  }
  parts
}

/// The mime type, lower-cased, and its parameters, keys lower-cased.
fn content_type(headers: &[(String, String)]) -> (String, HashMap<String, String>) {
  let value = header(headers, "content-type").unwrap_or("text/plain");
  let mut pieces = split_params(value).into_iter();
  let kind = pieces.next().unwrap_or("").trim().to_ascii_lowercase();
  let params = params_of(pieces);
  (kind, params)
}

/// A header value cut at each `;` that is not inside quotes.
///
/// A file name can hold a semicolon: `filename="Plan; draft 2.pdf"`. A
/// plain split cut it there, and the file lost its name's end and its
/// .pdf with it.
fn split_params(value: &str) -> Vec<&str> {
  let mut out = Vec::new();
  let mut start = 0;
  let mut quoted = false;
  let mut escaped = false;
  for (i, ch) in value.char_indices() {
    if escaped {
      escaped = false;
    } else if quoted && ch == '\\' {
      escaped = true;
    } else if ch == '"' {
      quoted = !quoted;
    } else if ch == ';' && !quoted {
      out.push(&value[start..i]);
      start = i + 1;
    }
  }
  out.push(&value[start..]);
  out
}

/// A parameter value without its quotes, `\"` read as `"`.
fn unquote(value: &str) -> String {
  let value = value.trim();
  let Some(inner) = value.strip_prefix('"') else { return value.to_string() };
  let inner = inner.strip_suffix('"').unwrap_or(inner);
  let mut out = String::with_capacity(inner.len());
  let mut chars = inner.chars();
  while let Some(ch) = chars.next() {
    if ch == '\\' {
      if let Some(next) = chars.next() {
        out.push(next);
        continue;
      }
    }
    out.push(ch);
  }
  out
}

fn params_of<'a>(pieces: impl Iterator<Item = &'a str>) -> HashMap<String, String> {
  let mut params: HashMap<String, String> = HashMap::new();
  // RFC 2231 continuations: name*0, name*1 … and name*=charset''value.
  let mut continued: Vec<(String, usize, String, bool)> = Vec::new();
  for piece in pieces {
    let Some((k, v)) = piece.split_once('=') else { continue };
    let key = k.trim().to_ascii_lowercase();
    let value = unquote(v);
    if let Some(base) = key.strip_suffix('*') {
      if let Some((name, index)) = base.split_once('*') {
        if let Ok(i) = index.parse() {
          continued.push((name.to_string(), i, value, true));
          continue;
        }
      }
      params.insert(base.to_string(), rfc2231_decode(&value));
      continue;
    }
    if let Some((name, index)) = key.split_once('*') {
      if let Ok(i) = index.parse() {
        continued.push((name.to_string(), i, value, false));
        continue;
      }
    }
    params.entry(key).or_insert(value);
  }
  if !continued.is_empty() {
    continued.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut joined: HashMap<String, (String, bool)> = HashMap::new();
    for (name, _, value, encoded) in continued {
      let entry = joined.entry(name).or_insert((String::new(), false));
      entry.0.push_str(&value);
      entry.1 |= encoded;
    }
    for (name, (value, encoded)) in joined {
      params.insert(name, if encoded { rfc2231_decode(&value) } else { value });
    }
  }
  params
}

/// `utf-8''caf%C3%A9.pdf` → café.pdf
fn rfc2231_decode(value: &str) -> String {
  let (charset, rest) = match value.splitn(3, '\'').collect::<Vec<_>>().as_slice() {
    [cs, _lang, rest] => (cs.to_string(), rest.to_string()),
    _ => ("utf-8".to_string(), value.to_string()),
  };
  let bytes = rest.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() + 0 && i + 2 <= bytes.len() - 1 {
      if let (Some(h), Some(l)) = ((bytes[i + 1] as char).to_digit(16), (bytes[i + 2] as char).to_digit(16)) {
        out.push((h * 16 + l) as u8);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  decode_charset(&out, &charset)
}

fn disposition_of(headers: &[(String, String)]) -> String {
  header(headers, "content-disposition")
    .map(|d| split_params(d)[0].trim().to_ascii_lowercase())
    .unwrap_or_default()
}

/// The part's file name, from Content-Disposition or Content-Type, decoded.
pub fn filename_of(headers: &[(String, String)]) -> Option<String> {
  let from_disposition = header(headers, "content-disposition")
    .and_then(|d| params_of(split_params(d).into_iter().skip(1)).get("filename").cloned());
  let from_type = header(headers, "content-type")
    .and_then(|d| params_of(split_params(d).into_iter().skip(1)).get("name").cloned());
  let raw = from_disposition.or(from_type)?;
  let name = decode_encoded_words(raw.trim()).trim().to_string();
  if name.is_empty() { None } else { Some(name) }
}

fn default_name(kind: &str) -> String {
  let ext = kind.rsplit('/').next().unwrap_or("bin");
  format!("attachment.{ext}")
}

fn transfer_encoding(headers: &[(String, String)]) -> String {
  header(headers, "content-transfer-encoding").unwrap_or("7bit").trim().to_ascii_lowercase()
}

/// The part's bytes as sent, decoded from its transfer encoding.
fn decode_bytes(part: &Part<'_>) -> Vec<u8> {
  decode_body(part.body, &transfer_encoding(&part.headers))
}

pub fn decode_body(body: &[u8], transfer_encoding: &str) -> Vec<u8> {
  match transfer_encoding {
    "quoted-printable" => qp_decode(body),
    "base64" => {
      let compact: Vec<u8> = body.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
      base64::engine::general_purpose::STANDARD
        .decode(&compact)
        .or_else(|_| {
          let usable = compact.len() - compact.len() % 4;
          base64::engine::general_purpose::STANDARD.decode(&compact[..usable])
        })
        .unwrap_or_default()
    }
    _ => body.to_vec(),
  }
}

fn decoded_size(part: &Part<'_>) -> usize {
  match transfer_encoding(&part.headers).as_str() {
    "base64" => part.body.iter().filter(|b| !b.is_ascii_whitespace()).count() * 3 / 4,
    _ => part.body.len(),
  }
}

fn decode_text(part: &Part<'_>, params: &HashMap<String, String>) -> String {
  let bytes = decode_bytes(part);
  let charset = params.get("charset").map(String::as_str).unwrap_or("utf-8");
  decode_charset(&bytes, charset)
}

fn cap(text: String, max: usize) -> String {
  if text.chars().count() <= max {
    return text;
  }
  let mut out: String = text.chars().take(max).collect();
  out.push_str("\n[truncated]");
  out
}

// ---------------------------------------------------------------------------
// The message as the server describes it, so the parts worth having are
// fetched on their own and the rest is only named
// ---------------------------------------------------------------------------

/// One leaf of a message, as BODYSTRUCTURE lists it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StructurePart {
  /// IMAP section, e.g. "1" or "2.1". Fetch with BODY.PEEK[section].
  pub section: String,
  /// "text/html", lower case.
  pub kind: String,
  pub params: HashMap<String, String>,
  pub content_id: Option<String>,
  /// Transfer encoding, lower case: "base64", "quoted-printable", "7bit".
  pub encoding: String,
  /// Encoded size in octets, as the server counts it.
  pub size: usize,
  /// "attachment", "inline", or empty.
  pub disposition: String,
  pub filename: Option<String>,
  /// The section of the multipart/alternative it stands in.
  pub alternative: Option<String>,
}

impl StructurePart {
  /// The size once decoded, from the encoded octets.
  pub fn decoded_size(&self) -> usize {
    if self.encoding == "base64" {
      self.size * 3 / 4
    } else {
      self.size
    }
  }
}

/// The leaves of a BODYSTRUCTURE, with their sections.
///
/// A multipart is a list whose first element is itself a list; its
/// children are numbered from one under the multipart's own section. A
/// single part is (type subtype params id description encoding size …),
/// with the disposition somewhere in the extension data after the size.
/// A message that is one part is section "1".
pub fn structure_parts(item: &crate::imap::Item) -> Vec<StructurePart> {
  let mut out = Vec::new();
  walk_structure(item, "", None, &mut out);
  out
}

fn walk_structure(item: &crate::imap::Item, prefix: &str, alternative: Option<&str>, out: &mut Vec<StructurePart>) {
  use crate::imap::Item;
  let list = item.as_list();
  if list.is_empty() {
    return;
  }
  if matches!(list[0], Item::List(_)) {
    // The subtype stands after the children.
    let subtype = list.iter().find(|i| !matches!(i, Item::List(_))).and_then(Item::as_str).unwrap_or_default();
    let alternative = alternative.or(subtype.eq_ignore_ascii_case("alternative").then_some(prefix));
    let mut n = 1;
    for child in &list {
      let Item::List(_) = child else { break };
      let section = if prefix.is_empty() { n.to_string() } else { format!("{prefix}.{n}") };
      walk_structure(child, &section, alternative, out);
      n += 1;
    }
    return;
  }
  let text = |i: usize| list.get(i).and_then(Item::as_str);
  let kind = format!("{}/{}", text(0).unwrap_or_default(), text(1).unwrap_or_default()).to_ascii_lowercase();
  let params = list.get(2).map(structure_params).unwrap_or_default();
  let content_id = text(3)
    .map(|c| c.trim().trim_matches(|ch| ch == '<' || ch == '>').to_string())
    .filter(|c| !c.is_empty());
  let encoding = text(5).unwrap_or_else(|| "7bit".into()).to_ascii_lowercase();
  let size = list.get(6).and_then(Item::as_u64).unwrap_or(0) as usize;
  let mut disposition = String::new();
  let mut filename: Option<String> = None;
  for ext in list.iter().skip(7) {
    let Item::List(d) = ext else { continue };
    let Some(word) = d.first().and_then(Item::as_str) else { continue };
    let word = word.to_ascii_lowercase();
    if word == "attachment" || word == "inline" {
      disposition = word;
      if let Some(p) = d.get(1) {
        filename = structure_params(p).get("filename").cloned();
      }
      break;
    }
  }
  let filename = filename.or_else(|| params.get("name").cloned()).filter(|n| !n.is_empty());
  let section = if prefix.is_empty() { "1".to_string() } else { prefix.to_string() };
  let alternative = alternative.map(str::to_string);
  out.push(StructurePart { section, kind, params, content_id, encoding, size, disposition, filename, alternative });
}

/// A parameter list — ("charset" "utf-8" "name" "a.pdf") — as a map with
/// lower-case keys, RFC 2231 pieces joined and decoded, encoded words
/// decoded.
fn structure_params(item: &crate::imap::Item) -> HashMap<String, String> {
  let list = item.as_list();
  let mut raw: Vec<(String, String)> = Vec::new();
  let mut i = 0;
  while i + 1 < list.len() {
    if let (Some(k), Some(v)) = (list[i].as_str(), list[i + 1].as_str()) {
      raw.push((k.to_ascii_lowercase(), v));
    }
    i += 2;
  }
  // "filename*0*", "filename*1*" … in number order, so *10* comes after
  // *9*, not after *1*; then "filename*", then plain.
  let order = |k: &str| {
    let (base, rest) = k.split_once('*').unwrap_or((k, ""));
    let index = rest.trim_end_matches('*').parse::<usize>().unwrap_or(0);
    (base.to_string(), index)
  };
  raw.sort_by(|a, b| order(&a.0).cmp(&order(&b.0)));
  let mut out: HashMap<String, String> = HashMap::new();
  let mut pieces: HashMap<String, String> = HashMap::new();
  for (k, v) in raw {
    if let Some(base) = k.strip_suffix('*') {
      let base = base.split('*').next().unwrap_or(base).to_string();
      pieces.entry(base).or_default().push_str(&v);
    } else if let Some((base, _)) = k.split_once('*') {
      pieces.entry(base.to_string()).or_default().push_str(&v);
    } else {
      out.insert(k, crate::imap::decode_encoded_words(&v));
    }
  }
  for (base, joined) in pieces {
    out.insert(base, rfc2231_decode(&joined));
  }
  out
}

/// The parts to fetch for a message, and the files to list without
/// fetching them.
#[derive(Debug, Default)]
pub struct PartPlan {
  /// The text and HTML parts to fetch, and how they make the message.
  pub words: Vec<StructurePart>,
  pub pieces: Vec<BodyPiece>,
  /// Pictures the HTML may ask for by cid, small enough to keep inline.
  pub inline: Vec<StructurePart>,
  /// Small calendar invites, fetched with the text: see `PartInfo::text`.
  pub calendars: Vec<StructurePart>,
  pub attachments: Vec<PartInfo>,
}

/// A text part larger than this is a document, not a message; it is not
/// fetched into the copy and the reader opens it as a file.
const MAX_TEXT_PART_BYTES: usize = 2_000_000;

/// Which parts to ask for. The text and the HTML that are not files, also
/// those below a file (the same rule as parse_message); pictures with a content id that fit the inline caps;
/// everything else by name only.
pub fn plan_parts(parts: &[StructurePart]) -> PartPlan {
  let mut plan = PartPlan::default();
  let mut picker = BodyPicker::default();
  for part in parts {
    let is_file = part.disposition == "attachment" || part.size > MAX_TEXT_PART_BYTES;
    picker.see(&part.section, if is_file { "" } else { &part.kind }, part.filename.is_some(), part.alternative.as_deref());
  }
  plan.words = parts.iter().filter(|p| picker.took(&p.section)).cloned().collect();
  let mut inline_total = 0usize;
  for part in parts {
    if picker.took(&part.section) || part.kind.starts_with("multipart/") {
      continue;
    }
    let is_inline_picture = part.kind.starts_with("image/")
      && part.content_id.is_some()
      && part.disposition != "attachment";
    if is_inline_picture {
      let size = part.decoded_size();
      if size <= MAX_INLINE_IMAGE_BYTES && inline_total + size <= MAX_INLINE_TOTAL_BYTES {
        inline_total += size;
        plan.inline.push(part.clone());
        continue;
      }
    }
    let is_calendar = part.kind == "text/calendar" || part.kind == "application/ics";
    let name = match &part.filename {
      Some(name) => name.clone(),
      None if is_calendar => "invite.ics".to_string(),
      // Words too long for the copy: a file, or nothing says they are there.
      None if part.kind == "text/plain" => "message.txt".to_string(),
      None if part.kind == "text/html" => "message.html".to_string(),
      None if part.disposition == "attachment" || !part.kind.starts_with("text/") => default_name(&part.kind),
      None => continue,
    };
    if is_calendar && part.decoded_size() <= MAX_CALENDAR_BYTES {
      plan.calendars.push(part.clone());
    }
    plan.attachments.push(PartInfo {
      section: part.section.clone(),
      filename: name,
      mime_type: if part.kind == "/" { "application/octet-stream".into() } else { part.kind.clone() },
      size: part.decoded_size(),
      content_id: part.content_id.clone(),
      text: None,
    });
  }
  plan.pieces = picker.pieces;
  plan
}

/// A picture of the plan as a file in the list.
fn listed_picture(part: &StructurePart) -> PartInfo {
  PartInfo {
    section: part.section.clone(),
    filename: part.filename.clone().unwrap_or_else(|| default_name(&part.kind)),
    mime_type: part.kind.clone(),
    size: part.decoded_size(),
    content_id: part.content_id.clone(),
    text: None,
  }
}

/// The message put together from the parts fetched for the plan.
/// `fetched` maps a section to its bytes as sent.
pub fn assemble(plan: &PartPlan, fetched: &HashMap<String, Vec<u8>>) -> ParsedMessage {
  let mut out = ParsedMessage::default();
  let decode = |part: &StructurePart| -> Option<String> {
    let bytes = fetched.get(&part.section)?;
    let decoded = decode_body(bytes, &part.encoding);
    let charset = part.params.get("charset").map(String::as_str).unwrap_or("utf-8");
    Some(decode_charset(&decoded, charset))
  };
  let (text, html) = join_bodies(&plan.pieces, |section| {
    plan.words.iter().find(|p| p.section == section).and_then(&decode)
  });
  out.text = text;
  out.html = html;
  out.attachments = plan.attachments.clone();
  let shown = out.html.clone().unwrap_or_default();
  for part in &plan.inline {
    let (Some(cid), Some(bytes)) = (&part.content_id, fetched.get(&part.section)) else {
      out.attachments.push(listed_picture(part));
      continue;
    };
    // Not in the text: a file, or nothing says that it is there.
    if !asks_for(&shown, cid) {
      out.attachments.push(listed_picture(part));
      continue;
    }
    let data = base64::engine::general_purpose::STANDARD.encode(decode_body(bytes, &part.encoding));
    out.inline_images.insert(cid.clone(), format!("data:{};base64,{data}", part.kind));
  }
  for part in &plan.calendars {
    let text = decode(part);
    if let Some(info) = out.attachments.iter_mut().find(|a| a.section == part.section) {
      info.text = text;
    }
  }
  out
}

/// The bytes of one part fetched on its own, decoded with the transfer
/// encoding its own headers name. `mime_head` is BODY[section.MIME].
pub fn decode_fetched_part(mime_head: &[u8], body: &[u8]) -> (Vec<u8>, String, Option<String>) {
  let headers = parse_headers(mime_head);
  let (kind, _) = content_type(&headers);
  let bytes = decode_body(body, &transfer_encoding(&headers));
  (bytes, if kind.is_empty() { "application/octet-stream".into() } else { kind }, filename_of(&headers))
}

/// A message's HTML with its own pictures written into it, as `data:`, for a
/// message that goes back into the composer. `parse_message` leaves a large
/// picture to the file list, which is right for a reader and not here: a
/// `cid:` in the composer names a part that no longer exists.
pub fn html_with_pictures(raw: &[u8], html: &str) -> String {
  if !html.contains("cid:") {
    return html.to_string();
  }
  let (head, body) = split_head(raw);
  let headers = parse_headers(head);
  let mut leaves: Vec<Part<'_>> = Vec::new();
  collect_leaves(&headers, body, "", None, &mut leaves, 0);
  let mut out = html.to_string();
  for part in &leaves {
    let (kind, _) = content_type(&part.headers);
    let Some(cid) = header(&part.headers, "content-id").map(|c| c.trim().trim_matches(|ch| ch == '<' || ch == '>').to_string()) else {
      continue;
    };
    if !kind.starts_with("image/") || cid.is_empty() {
      continue;
    }
    let data = base64::engine::general_purpose::STANDARD.encode(decode_bytes(part));
    out = put_picture(&out, &cid, &format!("data:{kind};base64,{data}"));
  }
  out
}

/// `cid:<id>` in quotes, replaced by the picture itself. With the quotes, so
/// that `image-1` does not match the start of `image-10`.
pub fn put_picture(html: &str, cid: &str, data: &str) -> String {
  html
    .replace(&format!("\"cid:{cid}\""), &format!("\"{data}\""))
    .replace(&format!("'cid:{cid}'"), &format!("'{data}'"))
}

/// One part of a raw message, by the section `parse_message` gave it: the
/// decoded bytes, the type, and the file name. For a provider that cannot
/// fetch one part on its own: EWS gives the whole message.
pub fn part_by_section(raw: &[u8], section: &str) -> Option<(Vec<u8>, String, Option<String>)> {
  let (head, body) = split_head(raw);
  let headers = parse_headers(head);
  let mut leaves: Vec<Part<'_>> = Vec::new();
  collect_leaves(&headers, body, "", None, &mut leaves, 0);
  let part = leaves.into_iter().find(|p| p.section == section)?;
  let (kind, _) = content_type(&part.headers);
  let kind = if kind.is_empty() { "application/octet-stream".to_string() } else { kind };
  Some((decode_bytes(&part), kind, filename_of(&part.headers)))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::imap::Item;

  #[test]
  fn an_invite_keeps_its_text_with_the_body() {
    let raw = concat!(
      "Subject: Meeting\r\n",
      "Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n",
      "--b\r\nContent-Type: text/plain\r\n\r\nSee you.\r\n",
      "--b\r\nContent-Type: text/calendar; charset=utf-8; method=REQUEST\r\n",
      "Content-Transfer-Encoding: base64\r\n\r\n",
      "QkVHSU46VkNBTEVOREFSDQpFTkQ6VkNBTEVOREFS\r\n",
      "--b--\r\n"
    );
    let parsed = parse_message(raw.as_bytes());
    let invite = parsed.attachments.iter().find(|a| a.mime_type == "text/calendar").unwrap();
    assert_eq!(invite.filename, "invite.ics");
    assert_eq!(invite.text.as_deref(), Some("BEGIN:VCALENDAR\r\nEND:VCALENDAR"));
    // The text goes into the stored body with the entry.
    let json = serde_json::to_value(&parsed.attachments).unwrap();
    assert!(json[0].get("text").is_some());
  }

  #[test]
  fn an_invite_is_fetched_with_the_text_by_its_section() {
    let calendar = StructurePart {
      section: "2".into(),
      kind: "text/calendar".into(),
      params: HashMap::new(),
      content_id: None,
      encoding: "7bit".into(),
      size: 40,
      disposition: String::new(),
      filename: None,
      alternative: None,
    };
    let mut big = calendar.clone();
    big.section = "3".into();
    big.size = 10_000_000;
    let plan = plan_parts(&[calendar, big]);
    assert_eq!(plan.calendars.iter().map(|p| p.section.as_str()).collect::<Vec<_>>(), vec!["2"]);
    let mut fetched = HashMap::new();
    fetched.insert("2".to_string(), b"BEGIN:VCALENDAR".to_vec());
    let parsed = assemble(&plan, &fetched);
    assert_eq!(parsed.attachments[0].text.as_deref(), Some("BEGIN:VCALENDAR"));
    assert_eq!(parsed.attachments[1].text, None);
  }

  #[test]
  fn takes_one_part_by_its_section() {
    let raw = concat!(
      "Subject: Two files\r\n",
      "Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n",
      "--b\r\nContent-Type: text/plain\r\n\r\nHello.\r\n",
      "--b\r\nContent-Type: application/pdf; name=\"plan.pdf\"\r\n",
      "Content-Disposition: attachment; filename=\"plan.pdf\"\r\n",
      "Content-Transfer-Encoding: base64\r\n\r\nJVBERi0x\r\n",
      "--b--\r\n"
    );
    let parsed = parse_message(raw.as_bytes());
    assert_eq!(parsed.attachments[0].section, "2");
    let (bytes, kind, name) = part_by_section(raw.as_bytes(), "2").unwrap();
    assert_eq!(bytes, b"%PDF-1");
    assert_eq!(kind, "application/pdf");
    assert_eq!(name.as_deref(), Some("plan.pdf"));
    assert!(part_by_section(raw.as_bytes(), "9").is_none());
  }

  #[test]
  fn a_file_name_keeps_a_semicolon_and_a_quote_inside_its_quotes() {
    let raw = concat!(
      "Subject: Reading list\r\n",
      "Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n",
      "--b\r\nContent-Type: text/plain\r\n\r\nHello.\r\n",
      "--b\r\nContent-Type: application/octet-stream; name=\"Reading 2027; part \\\"B\\\" final.pdf\"\r\n",
      "Content-Disposition: attachment;\r\n filename=\"Reading 2027; part \\\"B\\\" final.pdf\"; size=6\r\n",
      "Content-Transfer-Encoding: base64\r\n\r\nJVBERi0x\r\n",
      "--b--\r\n"
    );
    let parsed = parse_message(raw.as_bytes());
    assert_eq!(parsed.attachments.len(), 1);
    assert_eq!(parsed.attachments[0].filename, "Reading 2027; part \"B\" final.pdf");
    let (_, _, name) = part_by_section(raw.as_bytes(), "2").unwrap();
    assert_eq!(name.as_deref(), Some("Reading 2027; part \"B\" final.pdf"));
  }

  #[test]
  fn a_long_name_in_the_structure_is_joined_in_number_order() {
    // Eleven pieces: as text, *10* sorts before *2*.
    let pieces = ["Re", "ad", "in", "g ", "li", "st", " 2", "02", "7 ", "fi", "nal.pdf"];
    let mut params = Vec::new();
    for (i, piece) in pieces.iter().enumerate() {
      params.push(s(&format!("FILENAME*{i}")));
      params.push(s(piece));
    }
    let pdf = list(vec![
      s("APPLICATION"), s("PDF"), Item::Nil, Item::Nil, Item::Nil, s("BASE64"), Item::Num(8),
      Item::Nil, list(vec![s("ATTACHMENT"), list(params)]), Item::Nil, Item::Nil,
    ]);
    let parts = structure_parts(&pdf);
    assert_eq!(parts[0].filename.as_deref(), Some("Reading list 2027 final.pdf"));
  }

  fn s(v: &str) -> Item {
    Item::Str(v.into())
  }
  fn list(v: Vec<Item>) -> Item {
    Item::List(v)
  }

  /// multipart/mixed( multipart/alternative( text/plain, text/html ), image/png inline cid, application/pdf attachment )
  fn structure() -> Item {
    let plain = list(vec![
      s("TEXT"), s("PLAIN"), list(vec![s("CHARSET"), s("ISO-8859-1")]), Item::Nil, Item::Nil,
      s("QUOTED-PRINTABLE"), Item::Num(28), Item::Num(2), Item::Nil, Item::Nil, Item::Nil, Item::Nil,
    ]);
    let html = list(vec![
      s("TEXT"), s("HTML"), list(vec![s("CHARSET"), s("UTF-8")]), Item::Nil, Item::Nil,
      s("7BIT"), Item::Num(40), Item::Num(1), Item::Nil, Item::Nil, Item::Nil, Item::Nil,
    ]);
    let alternative = list(vec![plain, html, s("ALTERNATIVE"), list(vec![s("BOUNDARY"), s("alt")]), Item::Nil, Item::Nil, Item::Nil]);
    let picture = list(vec![
      s("IMAGE"), s("PNG"), list(vec![s("NAME"), s("pic.png")]), s("<pic1>"), Item::Nil, s("BASE64"), Item::Num(16),
      Item::Nil, list(vec![s("INLINE"), list(vec![s("FILENAME"), s("pic.png")])]), Item::Nil, Item::Nil,
    ]);
    let pdf = list(vec![
      s("APPLICATION"), s("PDF"), list(vec![s("NAME"), s("plain.pdf")]), Item::Nil, Item::Nil, s("BASE64"), Item::Num(4_000_000),
      Item::Nil, list(vec![s("ATTACHMENT"), list(vec![s("FILENAME*"), s("utf-8''caf%C3%A9%20menu.pdf")])]), Item::Nil, Item::Nil,
    ]);
    list(vec![alternative, picture, pdf, s("MIXED"), list(vec![s("BOUNDARY"), s("outer")]), Item::Nil, Item::Nil, Item::Nil])
  }

  #[test]
  fn the_structure_names_every_leaf_with_its_section() {
    let parts = structure_parts(&structure());
    let sections: Vec<(&str, &str)> = parts.iter().map(|p| (p.section.as_str(), p.kind.as_str())).collect();
    assert_eq!(
      sections,
      vec![("1.1", "text/plain"), ("1.2", "text/html"), ("2", "image/png"), ("3", "application/pdf")]
    );
    assert_eq!(parts[0].params.get("charset").map(String::as_str), Some("ISO-8859-1"));
    assert_eq!(parts[2].content_id.as_deref(), Some("pic1"));
    assert_eq!(parts[2].disposition, "inline");
    assert_eq!(parts[3].disposition, "attachment");
    assert_eq!(parts[3].filename.as_deref(), Some("café menu.pdf"));
  }

  #[test]
  fn the_plan_fetches_text_and_small_pictures_and_only_names_the_files() {
    let plan = plan_parts(&structure_parts(&structure()));
    assert_eq!(plan.words.iter().map(|p| p.section.as_str()).collect::<Vec<_>>(), vec!["1.1", "1.2"]);
    assert_eq!(plan.pieces.len(), 1);
    assert_eq!(plan.inline.iter().map(|p| p.section.as_str()).collect::<Vec<_>>(), vec!["2"]);
    assert_eq!(plan.attachments.len(), 1);
    assert_eq!(plan.attachments[0].section, "3");
    assert_eq!(plan.attachments[0].filename, "café menu.pdf");
    assert_eq!(plan.attachments[0].size, 3_000_000);
  }

  #[test]
  fn the_parts_fetched_are_put_together_like_a_whole_message() {
    let plan = plan_parts(&structure_parts(&structure()));
    let mut fetched = HashMap::new();
    fetched.insert("1.1".to_string(), b"K=E6re Ulrik,\r\nse billedet.".to_vec());
    fetched.insert("1.2".to_string(), b"<p>K\xc3\xa6re Ulrik, <img src=\"cid:pic1\"></p>".to_vec());
    fetched.insert("2".to_string(), b"iVBORw0KGgo=".to_vec());
    let m = assemble(&plan, &fetched);
    assert_eq!(m.text.as_deref(), Some("Kære Ulrik,\r\nse billedet."));
    assert!(m.html.as_deref().unwrap().contains("cid:pic1"));
    assert!(m.inline_images["pic1"].starts_with("data:image/png;base64,iVBOR"));
    assert_eq!(m.attachments.len(), 1);
  }

  #[test]
  fn a_single_part_message_is_section_one() {
    let one = list(vec![
      s("TEXT"), s("PLAIN"), list(vec![s("CHARSET"), s("UTF-8")]), Item::Nil, Item::Nil, s("7BIT"), Item::Num(5), Item::Num(1),
    ]);
    let parts = structure_parts(&one);
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].section, "1");
    let plan = plan_parts(&parts);
    assert_eq!(plan.words.iter().map(|p| p.section.as_str()).collect::<Vec<_>>(), vec!["1"]);
  }

  const RAW: &str = "From: Ann <ann@x.test>\r\nSubject: =?utf-8?Q?Caf=C3=A9?=\r\nContent-Type: multipart/mixed; boundary=\"outer\"\r\n\r\n\
--outer\r\nContent-Type: multipart/related; boundary=\"rel\"\r\n\r\n\
--rel\r\nContent-Type: multipart/alternative; boundary=\"alt\"\r\n\r\n\
--alt\r\nContent-Type: text/plain; charset=\"iso-8859-1\"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nK=E6re Ulrik,\r\nse billedet.\r\n\
--alt\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>K\u{e6}re Ulrik, <img src=\"cid:pic1\"></p>\r\n\
--alt--\r\n\
--rel\r\nContent-Type: image/png\r\nContent-ID: <pic1>\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: inline; filename=\"pic.png\"\r\n\r\niVBORw0KGgo=\r\n\
--rel--\r\n\
--outer\r\nContent-Type: application/pdf; name=\"plain.pdf\"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename*=utf-8''caf%C3%A9%20menu.pdf\r\n\r\nJVBERi0xLjQK\r\n\
--outer\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n\
--outer--\r\n";

  #[test]
  fn a_named_html_part_that_is_not_an_attachment_is_the_body() {
    let raw = "From: Kursus <noreply@example.test>\r\nContent-Type: multipart/mixed; boundary=\"m\"\r\n\r\n\
--m\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nK&aelig;re Ulrik\r\n\
--m\r\nContent-Type: text/html; charset=utf-8; name=\"attachment.html\"\r\n\r\n<p>K\u{e6}re Ulrik</p>\r\n\
--m\r\nContent-Type: text/html; charset=utf-8; name=\"notes.html\"\r\nContent-Disposition: attachment; filename=\"notes.html\"\r\n\r\n<p>a file</p>\r\n\
--m--\r\n";
    let m = parse_message(raw.as_bytes());
    assert_eq!(m.html.as_deref(), Some("<p>Kære Ulrik</p>"));
    let names: Vec<&str> = m.attachments.iter().map(|a| a.filename.as_str()).collect();
    assert_eq!(names, vec!["notes.html"]);
  }

  /// Words, a file, and words below the file, as Apple Mail sends them.
  #[test]
  fn the_words_below_a_file_are_part_of_the_message() {
    let raw = "Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n\
--m\r\nContent-Type: text/plain\r\n\r\nHere is the map.\r\n\
--m\r\nContent-Type: application/pdf; name=\"map.pdf\"\r\n\r\nxx\r\n\
--m\r\nContent-Type: text/plain\r\n\r\nCome at nine & bring gloves.\r\n\
--m--\r\n";
    let m = parse_message(raw.as_bytes());
    assert_eq!(m.text.as_deref(), Some("Here is the map.\n\nCome at nine & bring gloves."));
    assert_eq!(m.html, None);
    assert_eq!(m.attachments.len(), 1);

    // The same, with HTML around the file inside the alternative.
    let raw = "Content-Type: multipart/alternative; boundary=\"a\"\r\n\r\n\
--a\r\nContent-Type: text/plain\r\n\r\nHere is the map. Come at nine.\r\n\
--a\r\nContent-Type: multipart/mixed; boundary=\"m\"\r\n\r\n\
--m\r\nContent-Type: text/html\r\n\r\n<html><body>Here is the map.</body></html>\r\n\
--m\r\nContent-Type: application/pdf; name=\"map.pdf\"\r\n\r\nxx\r\n\
--m\r\nContent-Type: text/html\r\n\r\n<html><head></head><body class=\"x\">Come at nine.</body></html>\r\n\
--m--\r\n\
--a--\r\n";
    let m = parse_message(raw.as_bytes());
    assert_eq!(m.text.as_deref(), Some("Here is the map. Come at nine."), "the text says it once");
    assert_eq!(m.html.as_deref(), Some("<html><body>Here is the map.\n<br>\nCome at nine.</body></html>"));

    // A list's footer under an HTML mail, and an attached mail whose words
    // are its own.
    let raw = "Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n\
--m\r\nContent-Type: multipart/alternative; boundary=\"a\"\r\n\r\n\
--a\r\nContent-Type: text/plain\r\n\r\nHello all\r\n\
--a\r\nContent-Type: text/html\r\n\r\n<p>Hello all</p>\r\n\
--a--\r\n\
--m\r\nContent-Type: message/rfc822\r\n\r\nSubject: Old\r\n\r\nOld words\r\n\
--m\r\nContent-Type: text/plain\r\n\r\nTo leave: <list@haveklub.example>\r\n\
--m--\r\n";
    let m = parse_message(raw.as_bytes());
    assert_eq!(m.html.as_deref(), Some("<p>Hello all</p>\n<br>\n<div>To leave: &lt;list@haveklub.example&gt;</div>"));
    assert_eq!(m.text.as_deref(), Some("Hello all\n\nTo leave: <list@haveklub.example>"));
    assert_eq!(m.attachments.len(), 1);
  }

  #[test]
  fn the_plan_fetches_the_words_below_a_file_too() {
    let words = |kind: &str| {
      list(vec![s("TEXT"), s(kind), list(vec![s("CHARSET"), s("UTF-8")]), Item::Nil, Item::Nil, s("7BIT"), Item::Num(20), Item::Num(1)])
    };
    let pdf = list(vec![s("APPLICATION"), s("PDF"), list(vec![s("NAME"), s("map.pdf")]), Item::Nil, Item::Nil, s("BASE64"), Item::Num(400)]);
    let mixed = list(vec![words("HTML"), pdf, words("HTML"), s("MIXED")]);
    let plan = plan_parts(&structure_parts(&list(vec![words("PLAIN"), mixed, s("ALTERNATIVE")])));
    assert_eq!(plan.words.iter().map(|p| p.section.as_str()).collect::<Vec<_>>(), vec!["1", "2.1", "2.3"]);
    assert_eq!(plan.pieces.len(), 1);
    let fetched: HashMap<String, Vec<u8>> = [("1", "Map. Nine."), ("2.1", "<p>Map.</p>"), ("2.3", "<p>Nine.</p>")]
      .into_iter()
      .map(|(k, v)| (k.to_string(), v.as_bytes().to_vec()))
      .collect();
    let m = assemble(&plan, &fetched);
    assert_eq!(m.html.as_deref(), Some("<p>Map.</p>\n<br>\n<p>Nine.</p>"));
    assert_eq!(m.text.as_deref(), Some("Map. Nine."));
  }

  #[test]
  fn text_html_inline_pictures_and_files_are_read_with_their_sections() {
    let m = parse_message(RAW.as_bytes());
    assert_eq!(m.text.as_deref(), Some("Kære Ulrik,\r\nse billedet."));
    assert!(m.html.as_deref().unwrap().contains("cid:pic1"));
    assert_eq!(m.inline_images.len(), 1);
    assert!(m.inline_images["pic1"].starts_with("data:image/png;base64,iVBOR"));
    let names: Vec<(&str, &str)> = m.attachments.iter().map(|a| (a.filename.as_str(), a.section.as_str())).collect();
    assert_eq!(names, vec![("café menu.pdf", "2"), ("invite.ics", "3")]);
    assert_eq!(m.attachments[0].mime_type, "application/pdf");
    assert_eq!(m.attachments[0].size, 9);
  }

  #[test]
  fn a_single_part_message_is_section_one_and_html_becomes_text() {
    let raw = b"Content-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n\r\nPHA+SGkgPGI+dGhlcmU8L2I+PC9wPg==\r\n";
    let m = parse_message(raw);
    assert_eq!(m.html.as_deref(), Some("<p>Hi <b>there</b></p>"));
    assert_eq!(m.text.as_deref(), Some("Hi there"));
    assert!(m.attachments.is_empty());
  }

  /// Apple Mail marks a picture inline, also in a message of plain text.
  #[test]
  fn a_picture_that_the_text_does_not_show_is_a_file() {
    let raw = "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Hi</p><img src=\"cid:Used%40x\">\r\n--b\r\nContent-Type: image/png; name=\"a.png\"\r\nContent-ID: <used@x>\r\nContent-Disposition: inline\r\n\r\nxx\r\n--b\r\nContent-Type: image/jpeg; name=\"photo.jpg\"\r\nContent-ID: <other@x>\r\nContent-Disposition: inline\r\n\r\nyy\r\n--b--\r\n";
    let m = parse_message(raw.as_bytes());
    assert_eq!(m.inline_images.keys().collect::<Vec<_>>(), vec!["used@x"]);
    assert_eq!(m.attachments.iter().map(|a| a.filename.as_str()).collect::<Vec<_>>(), vec!["photo.jpg"]);

    // The same when the server gives the parts one by one.
    let part = |section: &str, kind: &str, cid: Option<&str>, name: Option<&str>| StructurePart {
      section: section.into(),
      kind: kind.into(),
      content_id: cid.map(str::to_string),
      encoding: "7bit".into(),
      size: 2,
      filename: name.map(str::to_string),
      ..Default::default()
    };
    let plan = plan_parts(&[
      part("1", "text/html", None, None),
      part("2", "image/png", Some("used@x"), Some("a.png")),
      part("3", "image/jpeg", Some("other@x"), Some("photo.jpg")),
    ]);
    let fetched = [("1", "<img src=\"cid:used@x\">"), ("2", "xx"), ("3", "yy")]
      .into_iter()
      .map(|(k, v)| (k.to_string(), v.as_bytes().to_vec()))
      .collect();
    let m = assemble(&plan, &fetched);
    assert_eq!(m.inline_images.keys().collect::<Vec<_>>(), vec!["used@x"]);
    assert_eq!(m.attachments.iter().map(|a| a.section.as_str()).collect::<Vec<_>>(), vec!["3"]);
  }

  #[test]
  fn a_long_letter_keeps_its_html() {
    let words = "<p>long</p>".repeat(60_000);
    let m = parse_message(format!("Content-Type: text/html\r\n\r\n{words}").as_bytes());
    assert_eq!(m.html.as_deref().map(str::len), Some(words.len()));
  }

  #[test]
  fn an_unreferenced_picture_is_a_file_and_an_attached_message_is_named_by_its_subject() {
    let raw = "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b\r\nContent-Type: image/jpeg\r\nContent-ID: <x>\r\nContent-Disposition: attachment; filename=\"photo.jpg\"\r\n\r\nxx\r\n--b\r\nContent-Type: message/rfc822\r\n\r\nSubject: Fwd: plan\r\n\r\nbody\r\n--b--\r\n";
    let m = parse_message(raw.as_bytes());
    assert!(m.inline_images.is_empty());
    let names: Vec<&str> = m.attachments.iter().map(|a| a.filename.as_str()).collect();
    assert_eq!(names, vec!["photo.jpg", "Fwd: plan.eml"]);
    assert_eq!(m.attachments[1].section, "3");
  }

  #[test]
  fn a_fetched_part_decodes_by_its_own_headers() {
    let (bytes, kind, name) = decode_fetched_part(
      b"Content-Type: text/plain; name=\"a.txt\"\r\nContent-Transfer-Encoding: base64\r\n\r\n",
      b"aGVsbG8=",
    );
    assert_eq!(bytes, b"hello");
    assert_eq!(kind, "text/plain");
    assert_eq!(name.as_deref(), Some("a.txt"));
  }
}
