//! The loopback half of the OAuth flow.
//!
//! An installed app has no server to redirect to, so it becomes one for a
//! moment. Google calls this the loopback flow, and it is the recommended way
//! for a desktop app: bind a port on 127.0.0.1, send the user to the browser,
//! and catch the redirect when it comes back.
//!
//! No secret takes part. The webview holds a PKCE verifier and proves it at the
//! exchange. See `products/mail/packages/mail/lib/mail/pkce.ts`.
//!
//! Three commands, because the port has to exist before the authorization URL
//! can name it: `oauth_bind` takes a port and holds it, `oauth_await_redirect`
//! waits on it, and `oauth_cancel` gives up on a wait the browser is never
//! going to answer — a user who closed the tab, or changed their mind.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tiny_http::{Header, Response, Server};
use crate::lock::LockExt;

#[derive(Default)]
pub struct OauthListener {
  /// Held behind an `Arc` rather than moved out to wait on, so that `cancel`
  /// can still reach the listener while a thread is blocked inside it.
  server: Mutex<Option<Arc<Server>>>,
}

/// Shown in the browser tab the user is left looking at.
/// What the browser says after the redirect. The mailbox is not connected
/// yet: the app still has to ask for the tokens, and that can fail.
fn page(words: &str) -> String {
  format!(
    "<!doctype html><meta charset=utf-8><title>Digital Habits: Mail</title>\
<body style=\"font:16px -apple-system,sans-serif;padding:3rem;text-align:center\"><p>{words}</p>"
  )
}
fn html(words: &str) -> Response<std::io::Cursor<Vec<u8>>> {
  let header: Header = "Content-Type: text/html; charset=utf-8".parse().unwrap();
  Response::from_string(page(words)).with_header(header)
}
const BACK_TO_MAIL: &str = "Go back to Mail to finish. You can close this tab.";
const NOT_CONNECTED: &str = "The mailbox was not connected. Go back to Mail to try again. You can close this tab.";

impl OauthListener {
  /// Bind a free port on the loopback address, and keep it.
  pub fn bind(&self) -> Result<u16, String> {
    let server = Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = server
      .server_addr()
      .to_ip()
      .ok_or_else(|| "loopback address has no port".to_string())?
      .port();
    *self.server.locked() = Some(Arc::new(server));
    Ok(port)
  }

  /// Give up on a wait, so the thread in `await_redirect` comes back.
  ///
  /// Nothing else could end it: `recv` blocks until a request arrives, and
  /// none is coming once the user has closed the browser tab or decided
  /// against connecting the mailbox at all. Without this the thread was held
  /// for the life of the app, the port with it, and the interface had no
  /// honest way to offer the reader a way out.
  ///
  /// Does nothing when no wait is in flight, so calling it twice is safe.
  pub fn cancel(&self) {
    if let Some(server) = self.server.locked().take() {
      server.unblock();
    }
  }

  /// Wait for the redirect, and answer what it carried.
  ///
  /// The state must match the one that started the flow. A mismatch means this
  /// redirect belongs to a different request, so it is refused.
  pub fn await_redirect(&self, expected_state: &str) -> Result<Value, String> {
    // Cloned, not taken: `cancel` needs to find it here while this waits.
    let server = self
      .server
      .locked()
      .clone()
      .ok_or_else(|| "no listener is bound".to_string())?;

    let local_port = server
      .server_addr()
      .to_ip()
      .ok_or_else(|| "loopback address has no port".to_string())?
      .port();

    let received = server
      .recv_timeout(std::time::Duration::from_secs(300))
      .map_err(|e| e.to_string())?;
    // Done with it either way — the port goes back, and a cancel arriving
    // after this finds nothing to unblock rather than the next flow's
    // listener.
    self.server.locked().take();
    let request = received.ok_or_else(|| "sign-in timed out waiting for the browser".to_string())?;
    let peer = request
      .remote_addr()
      .ok_or_else(|| "missing peer address on OAuth loopback".to_string())?;
    if !peer.ip().is_loopback() {
      let _ = request.respond(html(NOT_CONNECTED).with_status_code(403));
      return Err("rejected non-loopback OAuth connection".to_string());
    }
    if let Err(reason) = crate::oauth_peer::verify_same_user(peer.port(), local_port) {
      let _ = request.respond(html(NOT_CONNECTED).with_status_code(403));
      return Err(reason);
    }
    let url = format!("http://127.0.0.1{}", request.url());
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    let mut code = None;
    let mut state = None;
    let mut error = None;
    for (key, value) in parsed.query_pairs() {
      match key.as_ref() {
        "code" => code = Some(value.to_string()),
        "state" => state = Some(value.to_string()),
        "error" => error = Some(value.to_string()),
        _ => {}
      }
    }

    let result = if let Some(error) = error {
      Err(format!("the authorization was refused: {error}"))
    } else if state.as_deref() != Some(expected_state) {
      Err("the redirect did not match this request".to_string())
    } else {
      code.map(|code| json!({ "code": code })).ok_or_else(|| "the redirect carried no code".to_string())
    };
    let _ = request.respond(html(if result.is_ok() { BACK_TO_MAIL } else { NOT_CONNECTED }));
    result
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::Duration;

  fn get(port: u16, query: &str) -> String {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    write!(
      stream,
      "GET /callback?{query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
    )
    .expect("write");
    // Stay open until the server answers, as a browser does while waiting for the page.
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
  }

  #[test]
  fn it_catches_the_code_from_the_redirect() {
    let listener = OauthListener::default();
    let port = listener.bind().expect("bind");
    let browser = std::thread::spawn(move || get(port, "code=the-code&state=st8"));
    let result = listener.await_redirect("st8").expect("redirect");
    assert_eq!(result["code"], json!("the-code"));
    let shown = browser.join().unwrap();
    assert!(shown.contains(BACK_TO_MAIL) && !shown.contains("connected"), "{shown}");
  }

  #[test]
  fn it_refuses_a_redirect_for_another_request() {
    let listener = OauthListener::default();
    let port = listener.bind().expect("bind");
    std::thread::spawn(move || get(port, "code=the-code&state=someone-else"));
    let err = listener.await_redirect("st8").unwrap_err();
    assert!(err.contains("did not match"), "{err}");
  }

  #[test]
  fn it_reports_a_refusal_from_the_user() {
    let listener = OauthListener::default();
    let port = listener.bind().expect("bind");
    let browser = std::thread::spawn(move || get(port, "error=access_denied&state=st8"));
    let err = listener.await_redirect("st8").unwrap_err();
    assert!(err.contains("access_denied"), "{err}");
    let shown = browser.join().unwrap();
    assert!(shown.contains(NOT_CONNECTED), "the browser does not say that it worked: {shown}");
  }

  #[test]
  fn waiting_with_nothing_bound_says_so() {
    let listener = OauthListener::default();
    let err = listener.await_redirect("st8").unwrap_err();
    assert!(err.contains("no listener"), "{err}");
  }

  #[test]
  fn each_bind_takes_its_own_port() {
    let a = OauthListener::default();
    let b = OauthListener::default();
    assert_ne!(a.bind().unwrap(), b.bind().unwrap());
  }

  #[test]
  fn a_cancelled_wait_comes_back() {
    let listener = Arc::new(OauthListener::default());
    listener.bind().expect("bind");

    let waiting = Arc::clone(&listener);
    let thread = std::thread::spawn(move || waiting.await_redirect("state-1"));
    // Let the wait get as far as recv before it is called off.
    std::thread::sleep(Duration::from_millis(50));
    listener.cancel();

    let result = thread.join().expect("the wait ended");
    assert!(result.is_err(), "a cancelled wait answers with an error");
  }

  #[test]
  fn cancelling_when_nothing_waits_is_harmless() {
    let listener = OauthListener::default();
    listener.cancel();
    listener.bind().expect("bind");
    listener.cancel();
    listener.cancel();
  }

  #[test]
  fn a_new_sign_in_may_start_after_a_cancel() {
    let listener = OauthListener::default();
    let first = listener.bind().expect("bind");
    listener.cancel();
    let second = listener.bind().expect("bind again");
    assert_ne!(first, second, "the second sign-in takes a port of its own");
  }
}

/// Hosts this app will post a token request to.
///
/// The command below makes a request that no page could make for itself: from
/// the app process, with no origin and no same-origin rules. That is the point,
/// and it is also why the address is not the caller's to choose.
const TOKEN_HOSTS: &[&str] = &["login.microsoftonline.com", "oauth2.googleapis.com"];
const GOOGLE_PROXY_HOST: &str = "mail.digitalhabits.org";
const GOOGLE_PROXY_PATH: &str = "/google-token";

fn is_allowed_token_endpoint(parsed: &url::Url) -> bool {
  let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
  if TOKEN_HOSTS.contains(&host.as_str()) {
    return true;
  }
  host == GOOGLE_PROXY_HOST && parsed.path() == GOOGLE_PROXY_PATH
}

/// Post a form to a provider's token endpoint (or the stateless Google OAuth
/// token proxy), from outside the browser.
#[tauri::command]
pub async fn oauth_token_request(
  endpoint: String,
  mut form: HashMap<String, String>,
) -> Result<Value, String> {
  let parsed = url::Url::parse(&endpoint).map_err(|_| "bad endpoint".to_string())?;
  if parsed.scheme() != "https" {
    for v in form.values_mut() {
      zeroize::Zeroize::zeroize(v);
    }
    return Err("a token endpoint must be https".to_string());
  }
  let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
  if !is_allowed_token_endpoint(&parsed) {
    for v in form.values_mut() {
      zeroize::Zeroize::zeroize(v);
    }
    return Err(format!("{host} is not a token endpoint this app uses"));
  }

  let client = reqwest::Client::builder()
    .timeout(std::time::Duration::from_secs(30))
    .build()
    .map_err(|e| e.to_string())?;
  let response_res = client.post(parsed).form(&form).send().await;
  // Wipe all sensitive form values (refresh_token, code, code_verifier, client_secret) immediately.
  for v in form.values_mut() {
    zeroize::Zeroize::zeroize(v);
  }
  let response = response_res.map_err(|e| format!("the token request failed: {}", e.without_url()))?;

  let status = response.status().as_u16();
  let text = zeroize::Zeroizing::new(response.text().await.unwrap_or_default());
  // A gateway can answer HTML. The caller needs the status either way, so a
  // body that will not parse is reported rather than thrown away.
  let body: Value = serde_json::from_str(&text).unwrap_or(json!({ "error": "unexpected_response" }));
  Ok(json!({ "status": status, "body": body }))
}

#[cfg(test)]
mod token_request_tests {
  use super::*;

  fn refuse(endpoint: &str) -> String {
    tauri::async_runtime::block_on(oauth_token_request(
      endpoint.to_string(),
      HashMap::new(),
    ))
    .unwrap_err()
  }

  #[test]
  fn it_posts_only_to_the_providers_it_knows() {
    assert!(refuse("https://evil.example.com/token").contains("not a token endpoint"));
    // A host that merely ends with an allowed one is a different host.
    assert!(refuse("https://login.microsoftonline.com.evil.test/t")
      .contains("not a token endpoint"));
    // On the proxy host, only the exact token proxy path is allowed.
    assert!(refuse("https://mail.digitalhabits.org/health")
      .contains("not a token endpoint"));
    let allowed = url::Url::parse("https://mail.digitalhabits.org/google-token").unwrap();
    assert!(is_allowed_token_endpoint(&allowed));
  }

  #[test]
  fn it_refuses_anything_that_is_not_https() {
    assert!(refuse("http://login.microsoftonline.com/token").contains("https"));
    assert!(refuse("file:///etc/passwd").contains("https"));
    assert!(refuse("not a url").contains("bad endpoint"));
  }

}
