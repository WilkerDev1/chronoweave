//! Ephemeral localhost loopback HTTP receiver for Desktop OAuth (Supabase PKCE).
//!
//! Google rejects sign-in inside embedded WebViews (`403 disallowed_useragent`).
//! On desktop, the frontend calls [`start_oauth_loopback`] to bind an ephemeral
//! `127.0.0.1:<port>` listener, opens the Supabase authorize URL in the system
//! browser with `redirect_to=http://127.0.0.1:<port>/auth/callback`, and waits
//! for the single redirect request. Once received, this module answers with a
//! calm HTML confirmation page, focuses the main ChronoWeave window, and hands
//! the full callback URL to the frontend via the same `cw-oauth-callback` event
//! used by Android deep links.

#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;

#[cfg(desktop)]
use tauri::{AppHandle, Manager, Runtime};
#[cfg(desktop)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(desktop)]
use tokio::net::TcpListener;
#[cfg(desktop)]
use tokio::sync::oneshot;

#[cfg(desktop)]
const CALLBACK_PATH: &str = "/auth/callback";
#[cfg(desktop)]
const LOOPBACK_TIMEOUT: Duration = Duration::from_secs(300);
#[cfg(desktop)]
const MAX_REQUEST_BYTES: usize = 8192;

#[cfg(desktop)]
static ACTIVE_CANCEL: Mutex<Option<oneshot::Sender<()>>> = Mutex::new(None);

#[cfg(desktop)]
fn replace_cancel_slot(tx: oneshot::Sender<()>) {
    if let Ok(mut guard) = ACTIVE_CANCEL.lock() {
        if let Some(prev) = guard.take() {
            let _ = prev.send(());
        }
        *guard = Some(tx);
    }
}

/// Parses the request target from an HTTP/1.x request head if it is a `GET`
/// targeting `/auth/callback` (with optional query string).
#[cfg(any(desktop, test))]
pub(crate) fn parse_callback_target(request: &str) -> Option<&str> {
    let line = request.lines().next()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?;
    if method != "GET" {
        return None;
    }
    if target == CALLBACK_PATH
        || target.starts_with("/auth/callback?")
        || target.starts_with("/auth/callback#")
    {
        Some(target)
    } else {
        None
    }
}

#[cfg(any(desktop, test))]
fn callback_is_error(target: &str) -> bool {
    let query = target
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("");
    query.split('&').any(|pair| {
        matches!(
            pair.split_once('=').map(|(k, _)| k),
            Some("error" | "error_code" | "error_description")
        )
    })
}

#[cfg(any(desktop, test))]
pub(crate) fn render_callback_html(is_error: bool) -> String {
    let (title, heading, body, badge) = if is_error {
        (
            "Acceso no completado · ChronoWeave",
            "No se completó el acceso",
            "Vuelve a ChronoWeave para intentarlo de nuevo. Ya puedes cerrar esta pestaña.",
            "Acceso cancelado",
        )
    } else {
        (
            "Sesión iniciada · ChronoWeave",
            "Sesión iniciada",
            "Ya puedes volver a ChronoWeave y cerrar esta pestaña.",
            "Listo",
        )
    };
    format!(
        "<!doctype html>\
<html lang=\"es\">\
<head>\
<meta charset=\"utf-8\"/>\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>\
<title>{title}</title>\
<style>\
:root{{--bg:#FFF8F2;--card:#FFFFFF;--ink:#231B15;--muted:#6B5D52;--border:#E8DDD4;--accent:#A64B2A;--sage-bg:#E6EFE9;--sage-ink:#24523A}}\
@media(prefers-color-scheme:dark){{:root{{--bg:#171411;--card:#211C18;--ink:#F6EFE8;--muted:#B4A69A;--border:#352D27;--accent:#E68B67;--sage-bg:#1E3327;--sage-ink:#9FD0B4}}}}\
*{{box-sizing:border-box}}\
body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}}\
main{{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:24px;padding:32px 28px;text-align:center}}\
.pill{{display:inline-block;padding:6px 14px;border-radius:999px;font-size:13px;font-weight:600;background:var(--sage-bg);color:var(--sage-ink);margin-bottom:16px}}\
h1{{margin:0 0 10px;font-size:24px;line-height:1.2;letter-spacing:-0.02em}}\
p{{margin:0;color:var(--muted);font-size:15px;line-height:1.5}}\
.brand{{margin-top:22px;font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:var(--accent);font-weight:600}}\
</style>\
</head>\
<body>\
<main>\
<div class=\"pill\">{badge}</div>\
<h1>{heading}</h1>\
<p>{body}</p>\
<div class=\"brand\">ChronoWeave</div>\
</main>\
</body>\
</html>"
    )
}

#[cfg(desktop)]
async fn serve_single_callback(listener: TcpListener, mut cancel_rx: oneshot::Receiver<()>) -> Option<String> {
    let port = listener.local_addr().ok()?.port();
    let deadline = tokio::time::sleep(LOOPBACK_TIMEOUT);
    tokio::pin!(deadline);

    loop {
        let stream = tokio::select! {
            _ = &mut deadline => return None,
            _ = &mut cancel_rx => return None,
            accepted = listener.accept() => match accepted {
                Ok((s, _)) => s,
                Err(_) => return None,
            }
        };

        if let Some(full_url) = handle_connection(stream, port).await {
            return Some(full_url);
        }
    }
}

#[cfg(any(desktop, test))]
async fn handle_connection(mut stream: tokio::net::TcpStream, port: u16) -> Option<String> {
    let mut buf = vec![0u8; MAX_REQUEST_BYTES];
    let n = match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return None,
    };
    let req = String::from_utf8_lossy(&buf[..n]);

    let Some(target) = parse_callback_target(&req) else {
        let is_favicon = req.starts_with("GET /favicon.ico ");
        let resp = if is_favicon {
            "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
        } else {
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        };
        let _ = stream.write_all(resp.as_bytes()).await;
        let _ = stream.shutdown().await;
        return None;
    };

    let full_url = format!("http://127.0.0.1:{port}{target}");
    let html = render_callback_html(callback_is_error(target));
    let response = format!(
        "HTTP/1.1 200 OK\r\n\
Content-Type: text/html; charset=utf-8\r\n\
Cache-Control: no-store\r\n\
Content-Length: {}\r\n\
Connection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
    Some(full_url)
}

#[cfg(desktop)]
fn deliver_callback_to_webview<R: Runtime>(app: &AppHandle<R>, url: &str) {
    let _ = crate::show_main_window(app);
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else {
        return;
    };
    let Ok(quoted) = serde_json::to_string(url) else {
        return;
    };
    let script = format!(
        "(function(){{var u={quoted};window.__cwPendingOAuthUrl=u;window.dispatchEvent(new CustomEvent('cw-oauth-callback',{{detail:u}}));}})();"
    );
    let _ = window.eval(&script);
}

/// Starts an ephemeral localhost callback listener on `127.0.0.1:0` and returns
/// its `http://127.0.0.1:<port>/auth/callback` redirect URI.
#[tauri::command]
#[cfg(desktop)]
pub async fn start_oauth_loopback<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("oauth_loopback_bind_failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("oauth_loopback_addr_failed: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let (cancel_tx, cancel_rx) = oneshot::channel();
    replace_cancel_slot(cancel_tx);

    tauri::async_runtime::spawn(async move {
        if let Some(full_url) = serve_single_callback(listener, cancel_rx).await {
            deliver_callback_to_webview(&app, &full_url);
        }
    });

    Ok(redirect_uri)
}

#[tauri::command]
#[cfg(not(desktop))]
pub async fn start_oauth_loopback() -> Result<String, String> {
    Err("unsupported_on_mobile".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    #[test]
    fn parses_callback_targets_strictly() {
        assert_eq!(
            parse_callback_target("GET /auth/callback?code=abc123 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            Some("/auth/callback?code=abc123")
        );
        assert_eq!(
            parse_callback_target("GET /auth/callback?error=access_denied HTTP/1.1\r\n\r\n"),
            Some("/auth/callback?error=access_denied")
        );
        assert_eq!(
            parse_callback_target("GET /favicon.ico HTTP/1.1\r\n\r\n"),
            None
        );
        assert_eq!(
            parse_callback_target("POST /auth/callback?code=abc HTTP/1.1\r\n\r\n"),
            None
        );
    }

    #[test]
    fn renders_clean_html_without_banned_styles() {
        let ok = render_callback_html(false);
        assert!(ok.contains("Sesión iniciada"));
        assert!(!ok.contains("linear-gradient"));
        assert!(!ok.contains("@keyframes"));
        let err = render_callback_html(true);
        assert!(err.contains("No se completó el acceso"));
    }

    #[tokio::test]
    async fn loopback_ignores_favicon_and_returns_callback_url() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (_tx, rx) = oneshot::channel();
        let server = tokio::spawn(serve_single_callback(listener, rx));

        // 1. Browser favicon probe should not consume the callback slot.
        let mut fav = TcpStream::connect(addr).await.unwrap();
        fav.write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut fav_resp = String::new();
        fav.read_to_string(&mut fav_resp).await.unwrap();
        assert!(fav_resp.starts_with("HTTP/1.1 204"));

        // 2. Real OAuth callback returns 200 HTML and resolves the server task.
        let mut cb = TcpStream::connect(addr).await.unwrap();
        cb.write_all(b"GET /auth/callback?code=pkce-code-999 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut cb_resp = String::new();
        cb.read_to_string(&mut cb_resp).await.unwrap();
        assert!(cb_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(cb_resp.contains("ChronoWeave"));

        let got = server.await.unwrap();
        assert_eq!(
            got.as_deref(),
            Some(format!("http://127.0.0.1:{}/auth/callback?code=pkce-code-999", addr.port()).as_str())
        );
    }
}
