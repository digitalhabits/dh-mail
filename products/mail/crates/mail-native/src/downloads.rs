//! Saving an attachment to disk.
//!
//! A webview has no downloads folder. In a browser an `<a download>` is handled
//! by the browser itself, and there is nothing for the app to do; here the page
//! reads the bytes and hands them over, and this writes the file.
//!
//! The name comes from the message, which means it comes from whoever sent it.
//! It is treated as untrusted text: only the last path segment survives, and
//! only characters that cannot walk out of the folder.

use std::path::{Path, PathBuf};

/// A file name that cannot escape the folder it is written to.
///
/// A sender controls this string. `../../.ssh/authorized_keys` must become a
/// plain name, not a path, and an empty result must still be a file.
pub fn safe_file_name(filename: &str) -> String {
  // Both separators: a name made on Windows arrives with backslashes.
  let base = filename
    .rsplit(['/', '\\'])
    .next()
    .unwrap_or("")
    .trim()
    .trim_start_matches('.');

  let cleaned: String = base
    .chars()
    .filter(|c| !c.is_control() && !is_bidi_override(*c))
    .map(|c| if c == ':' { '_' } else { c })
    .collect();

  let cleaned = cleaned.trim().to_string();
  if cleaned.is_empty() {
    return "attachment".to_string();
  }
  // Long names are refused by the file system, and the tail matters least.
  if cleaned.len() > 200 {
    return cleaned.chars().take(200).collect();
  }
  cleaned
}

/// Characters that reorder the text around them.
///
/// "in\u{202e}gnp.exe" reads as "inexe.png" in a file listing while still
/// being an executable. Nothing legitimate needs these in a file name.
fn is_bidi_override(c: char) -> bool {
  matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}')
}

/// A path in `dir` that nothing occupies, by adding " (2)", " (3)", and so on.
///
/// Overwriting a file the user already has is not recoverable, so it is never
/// done. This is what a browser does with a repeated download.
pub fn unique_path(dir: &Path, filename: &str, exists: &dyn Fn(&Path) -> bool) -> PathBuf {
  let first = dir.join(filename);
  if !exists(&first) {
    return first;
  }
  let (stem, extension) = match filename.rfind('.') {
    // A leading dot is the whole name, not an extension.
    Some(dot) if dot > 0 => (&filename[..dot], &filename[dot..]),
    _ => (filename, ""),
  };
  for n in 2..1000 {
    let candidate = dir.join(format!("{stem} ({n}){extension}"));
    if !exists(&candidate) {
      return candidate;
    }
  }
  dir.join(format!("{stem} ({}){extension}", 1000))
}

/// Decode base64, taking either alphabet.
///
/// A lookup table rather than a search: an attachment can be 25 MB, which is
/// 33 MB of base64, and scanning an alphabet per character is far too slow.
/// Drop the files in `dir` last written more than `keep` ago.
///
/// Mail hands a file to another app by writing a copy in the temporary
/// folder: an invite for the calendar, an attachment for a drag, a draft for
/// Outlook. The other app opens it by path, so the copy must stay while that
/// happens. Nothing deletes it afterwards, and without a sweep the folder
/// becomes every invite and attachment the reader ever opened.
///
/// Give the folder to one kind of file and sweep the whole of it. A sweep of
/// a shared folder by name would reach files another app wrote.
///
/// Best effort: a file that will not go is not a reason to refuse the thing
/// the reader asked for.
pub fn sweep_older_than(dir: &Path, keep: std::time::Duration) {
  let Ok(entries) = std::fs::read_dir(dir) else {
    return;
  };
  let now = std::time::SystemTime::now();
  for entry in entries.flatten() {
    let old = entry
      .metadata()
      .and_then(|m| m.modified())
      .map(|at| now.duration_since(at).unwrap_or_default() > keep)
      .unwrap_or(false);
    if !old {
      continue;
    }
    // Outlook gets a folder per draft, the calendar a file. Take either.
    if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
      let _ = std::fs::remove_dir_all(entry.path());
    } else {
      let _ = std::fs::remove_file(entry.path());
    }
  }
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
  let mut table = [255u8; 256];
  let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (index, byte) in alphabet.iter().enumerate() {
    table[*byte as usize] = index as u8;
  }
  // base64url, so the same decoder takes what either encoder wrote.
  table[b'-' as usize] = 62;
  table[b'_' as usize] = 63;

  let mut acc: u32 = 0;
  let mut bits = 0;
  let mut out = Vec::with_capacity(input.len() / 4 * 3);
  for byte in input.bytes() {
    if byte == b'=' {
      break;
    }
    if byte.is_ascii_whitespace() {
      continue;
    }
    let value = table[byte as usize];
    if value == 255 {
      return Err("the attachment data is not base64".to_string());
    }
    acc = (acc << 6) | value as u32;
    bits += 6;
    if bits >= 8 {
      bits -= 8;
      out.push((acc >> bits) as u8);
    }
  }
  Ok(out)
}

/// Write the attachment, and answer where it went.
///
/// `open` opens the file with whatever handles it. Otherwise the file manager
/// is pointed at it, which says where it went without launching anything.
/// A program or a script is never opened, only shown (download_safety.rs).
///
/// Async, and the work on a blocking thread. A plain command runs on the
/// main thread, which is the thread the windows are drawn on: decoding
/// thirty megabytes of base64 and writing them there stopped the whole app
/// for as long as it took.
///
/// `folder` is where the reader keeps their downloads, chosen in the
/// Download button's menu; Downloads when it is not given or is gone.
/// `ask` shows the Mac's Save dialog there first (Save as…, or Always ask).
/// The answer is "" when the dialog was cancelled.
#[tauri::command]
pub async fn save_attachment(
  app: tauri::AppHandle,
  filename: String,
  content_base64: String,
  open: bool,
  folder: Option<String>,
  ask: Option<bool>,
) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || {
    save_attachment_now(&app, &filename, &content_base64, open, folder.as_deref(), ask.unwrap_or(false))
  })
  .await
  .map_err(|e| e.to_string())?
}

/// The folders the Download menu offers by name, and home, to write the
/// others short ("~/Projects").
#[tauri::command]
pub fn download_places(app: tauri::AppHandle) -> serde_json::Value {
  use tauri::Manager;
  let path = app.path();
  let text = |p: Result<PathBuf, tauri::Error>| p.ok().map(|p| p.to_string_lossy().to_string());
  serde_json::json!({
    "downloads": text(path.download_dir()),
    "desktop": text(path.desktop_dir()),
    "home": text(path.home_dir()),
  })
}

/// The folder to save in: the reader's, while it is there, else Downloads.
fn save_folder(app: &tauri::AppHandle, folder: Option<&str>) -> Result<PathBuf, String> {
  use tauri::Manager;
  if let Some(chosen) = folder.map(str::trim).filter(|f| !f.is_empty()) {
    let chosen = PathBuf::from(chosen);
    // A folder that was moved or deleted is not made again: Downloads.
    if chosen.is_absolute() && chosen.is_dir() {
      return Ok(chosen);
    }
  }
  // A phone has no downloads folder the app may write to as a desktop
  // does — iOS answers with an error, and Android's is not this app's — so
  // the file goes under the app's own data directory there, where the
  // system's file app can still reach it.
  let dir = app
    .path()
    .download_dir()
    .or_else(|_| app.path().app_data_dir().map(|d| d.join("Downloads")))
    .map_err(|e| format!("Couldn't find the downloads folder: {e}"))?;
  std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't open the downloads folder: {e}"))?;
  Ok(dir)
}

fn save_attachment_now(
  app: &tauri::AppHandle,
  filename: &str,
  content_base64: &str,
  open: bool,
  folder: Option<&str>,
  ask: bool,
) -> Result<String, String> {
  let bytes = decode_base64(content_base64)?;
  let dir = save_folder(app, folder)?;
  let name = safe_file_name(filename);

  // The Mac's own dialog, which asks before it replaces a file. Its answer
  // is None when the reader cancelled.
  let ask_where = || -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    match app.dialog().file().set_directory(&dir).set_file_name(&name).blocking_save_file() {
      Some(chosen) => chosen.into_path().map(Some).map_err(|e| {
        log::warn!("[mail-downloads] invalid save location: {e}");
        "Could not use that location.".to_string()
      }),
      None => Ok(None),
    }
  };
  let mut path = if ask {
    match ask_where()? {
      Some(path) => path,
      None => return Ok(String::new()),
    }
  } else {
    unique_path(&dir, &name, &|p| p.exists())
  };
  let mut written = std::fs::write(&path, &bytes);
  // The App Store build runs in Apple's sandbox. It may write in a folder
  // the reader chose only until Mail quits, so the next day that folder is
  // refused. The dialog gives the leave again, and starts in that folder.
  if !ask && matches!(&written, Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied) {
    match ask_where()? {
      Some(chosen) => {
        path = chosen;
        written = std::fs::write(&path, &bytes);
      }
      None => return Ok(String::new()),
    }
  }
  written.map_err(|e| {
    log::warn!("[mail-downloads] could not save attachment: {e}");
    "Could not save the file.".to_string()
  })?;

  // Mark the file as a download, so that Gatekeeper or SmartScreen checks
  // it before it runs. If the mark fails, the app does not open the file.
  // The log gives no file name: the name comes from the message.
  let marked = match crate::download_safety::mark_as_downloaded(&path) {
    Ok(()) => true,
    Err(e) => {
      log::warn!("[mail-downloads] could not mark a saved attachment as a download: {e}");
      false
    }
  };
  let saved_name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
  // A program or a script is saved, but only shown in Finder or Explorer.
  let open = crate::download_safety::may_open(open, marked, &saved_name);

  // The file is written either way. Failing to show it is not a failure to
  // save it, so neither branch below stops the command.
  #[cfg(target_os = "macos")]
  {
    let mut command = std::process::Command::new("open");
    if !open {
      command.arg("-R");
    }
    // Started, not waited for. The file is written by now, and Finder can
    // take a second or more to come forward: the answer used to wait for it,
    // so "Saved" was said that much later than the file was saved.
    // On a thread of its own, which waits so that the child is reaped.
    command.arg(&path);
    std::thread::spawn(move || {
      let _ = command.status();
    });
  }

  // Everywhere else, through the opener plugin rather than a command line of
  // our own. `explorer /select,<path>` is the Windows equivalent of `open -R`,
  // but it wants its path punctuated in a way that does not survive being
  // passed as one argument, and the plugin has already solved that.
  #[cfg(not(target_os = "macos"))]
  {
    use tauri_plugin_opener::OpenerExt;
    let opener = app.opener();
    let _ = if open {
      opener.open_path(path.to_string_lossy(), None::<&str>)
    } else {
      opener.reveal_item_in_dir(&path)
    };
  }

  Ok(path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::collections::HashSet;

  /// The sweep deletes. A window that is too wide takes a file the other app
  /// still has open, and one that is too narrow keeps the reader's mail in a
  /// shared folder for good.
  #[test]
  fn a_sweep_takes_the_old_files_and_leaves_the_new() {
    let day = std::time::Duration::from_secs(24 * 60 * 60);
    let dir = std::env::temp_dir().join(format!("dh-mail-sweep-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let old = dir.join("yesterday.ics");
    let fresh = dir.join("just-now.ics");
    std::fs::write(&old, b"x").unwrap();
    std::fs::write(&fresh, b"x").unwrap();
    let two_days = std::time::SystemTime::now() - day * 2;
    std::fs::File::options().write(true).open(&old).unwrap().set_modified(two_days).unwrap();

    sweep_older_than(&dir, day);

    assert!(!old.exists(), "a file older than the window goes");
    assert!(fresh.exists(), "a file inside the window stays");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// The Outlook hand-over leaves a folder per draft, with the attachments
  /// inside it. A sweep that took only files would leave every one of them.
  #[test]
  fn a_sweep_takes_a_whole_folder_with_what_is_in_it() {
    let dir = std::env::temp_dir().join(format!("dh-mail-sweepdir-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("a-draft").join("0")).unwrap();
    std::fs::write(dir.join("a-draft").join("0").join("report.pdf"), b"x").unwrap();

    // Nothing is kept, so everything already there is old enough to go.
    sweep_older_than(&dir, std::time::Duration::ZERO);

    assert!(!dir.join("a-draft").exists(), "the folder goes whole");
    assert!(dir.exists(), "the folder swept is not itself removed");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// The sweep runs before the folder exists, on the first invite of a launch.
  #[test]
  fn a_sweep_of_a_folder_that_is_not_there_does_nothing() {
    let missing = std::env::temp_dir().join(format!("dh-mail-absent-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&missing);
    sweep_older_than(&missing, std::time::Duration::from_secs(1));
    assert!(!missing.exists());
  }

  #[test]
  fn it_strips_a_path_out_of_a_sender_supplied_name() {
    assert_eq!(safe_file_name("../../.ssh/authorized_keys"), "authorized_keys");
    assert_eq!(safe_file_name("C:\\Windows\\evil.exe"), "evil.exe");
    assert_eq!(safe_file_name("/etc/passwd"), "passwd");
    // A name that is only dots would otherwise reach the parent folder.
    assert_eq!(safe_file_name(".."), "attachment");
    assert_eq!(safe_file_name("."), "attachment");
    assert_eq!(safe_file_name(""), "attachment");
    assert_eq!(safe_file_name("   "), "attachment");
  }

  #[test]
  fn it_keeps_an_ordinary_name_as_it_is() {
    assert_eq!(safe_file_name("apple-icon.png"), "apple-icon.png");
    assert_eq!(safe_file_name("Møde på fredag.pdf"), "Møde på fredag.pdf");
    assert_eq!(safe_file_name("報告書.xlsx"), "報告書.xlsx");
  }

  #[test]
  fn it_removes_characters_that_break_a_path_or_a_file_listing() {
    assert_eq!(safe_file_name("bad\nname.txt"), "badname.txt");
    assert_eq!(safe_file_name("a:b.txt"), "a_b.txt");
    // Written out, this reads as "inexe.png" while still being an executable.
    assert_eq!(safe_file_name("in\u{202e}gnp.exe"), "ingnp.exe");
    assert_eq!(safe_file_name("a\u{200f}b.png"), "ab.png");
  }

  #[test]
  fn it_never_overwrites_a_file_the_user_already_has() {
    let taken: HashSet<PathBuf> = ["/d/a.png", "/d/a (2).png"]
      .iter()
      .map(PathBuf::from)
      .collect();
    let path = unique_path(Path::new("/d"), "a.png", &|p| taken.contains(p));
    assert_eq!(path, PathBuf::from("/d/a (3).png"));
  }

  #[test]
  fn a_free_name_is_used_as_it_is() {
    let path = unique_path(Path::new("/d"), "a.png", &|_| false);
    assert_eq!(path, PathBuf::from("/d/a.png"));
  }

  #[test]
  fn the_counter_goes_before_the_extension() {
    let path = unique_path(Path::new("/d"), "report.tar.gz", &|p| {
      p == Path::new("/d/report.tar.gz")
    });
    assert_eq!(path, PathBuf::from("/d/report.tar (2).gz"));
    // A name with no extension still gets a counter.
    let path = unique_path(Path::new("/d"), "LICENSE", &|p| {
      p == Path::new("/d/LICENSE")
    });
    assert_eq!(path, PathBuf::from("/d/LICENSE (2)"));
  }

  #[test]
  fn it_decodes_what_the_page_encoded() {
    assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
    assert_eq!(decode_base64("YQ==").unwrap(), b"a");
    assert_eq!(decode_base64("YWI=").unwrap(), b"ab");
    assert_eq!(decode_base64("YWJj").unwrap(), b"abc");
    // Unpadded, which is how base64url is written.
    assert_eq!(decode_base64("YWJjZA").unwrap(), b"abcd");
  }

  #[test]
  fn it_takes_either_alphabet_and_ignores_wrapping() {
    // 0xFB 0xFF encodes as "+/8=" in base64 and "-_8" in base64url.
    assert_eq!(decode_base64("+/8=").unwrap(), vec![0xfb, 0xff]);
    assert_eq!(decode_base64("-_8").unwrap(), vec![0xfb, 0xff]);
    assert_eq!(decode_base64("YWJj\n YWJj").unwrap(), b"abcabc");
  }

  #[test]
  fn it_refuses_data_that_is_not_base64() {
    assert!(decode_base64("not base64!").is_err());
  }

  #[test]
  fn every_byte_survives_a_round_trip() {
    // PNG headers and anything else binary must come back exactly.
    let bytes: Vec<u8> = (0..=255u8).collect();
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::new();
    for chunk in bytes.chunks(3) {
      let b = [
        chunk[0],
        *chunk.get(1).unwrap_or(&0),
        *chunk.get(2).unwrap_or(&0),
      ];
      let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
      for i in 0..4 {
        if i <= chunk.len() {
          encoded.push(alphabet[((n >> (18 - i * 6)) & 63) as usize] as char);
        } else {
          encoded.push('=');
        }
      }
    }
    assert_eq!(decode_base64(&encoded).unwrap(), bytes);
  }
}
