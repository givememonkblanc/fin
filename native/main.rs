mod agent;
mod channels;
mod domains;
mod http;
mod storage;

pub(crate) use agent::{browser, evidence, team};
pub(crate) use channels::{services, telegram, twilio};
pub(crate) use domains::{booking, calendar, heartbeat, jobs, meeting, places};
pub(crate) use http::{api, setup};
pub(crate) use storage::{reef, store};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        OriginalUri, Query, State,
        ws::{Message, WebSocketUpgrade},
    },
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use rusqlite::{Connection, params};
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, oneshot};
include!(concat!(env!("OUT_DIR"), "/assets.rs"));

type App = Arc<Fin>;
struct Fin {
    tickets: Mutex<HashMap<String, twilio::Ticket>>,
    telegram: telegram::Bot,
    advisor: Option<team::Advisor>,
    dir: PathBuf,
    base: String,
    token: String,
    conn: Mutex<Connection>,
    reef: Option<Arc<reef::Tracker>>,
    events: broadcast::Sender<String>,
    http: reqwest::Client,
    pending: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    turns: Mutex<HashMap<String, Arc<agent::Turn>>>,
    busy: Mutex<HashSet<String>>,
    browser: tokio::sync::Mutex<browser::Browser>,
    frame: Mutex<V>,
    devices: Mutex<V>,
}
impl Fin {
    fn db(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap()
    }
    fn emit(&self, v: V) {
        let _ = self.events.send(v.to_string());
    }
    fn changed(&self) {
        self.emit(json!({"type":"state_changed"}))
    }
    fn v(&self) -> Result<V> {
        store::vault(&self.db())
    }
}
fn env(k: &str) -> Option<String> {
    std::env::var(k)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn id() -> String {
    format!("native_{}", uuid::Uuid::new_v4().simple())
}
fn txt(v: &V) -> &str {
    v.as_str().unwrap_or("")
}
fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
fn req<'a>(b: &'a V, k: &str) -> Result<&'a str> {
    b[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err(400, "필수 입력을 확인해 주세요."))
}
fn is_private_or_metadata_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h.is_empty() || h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
            }
            std::net::IpAddr::V6(v6) => {
                if let Some(v4) = v6.to_ipv4_mapped() {
                    return is_private_or_metadata_host(&v4.to_string());
                }
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || v6.is_unique_local()
                    || v6.is_unicast_link_local()
            }
        };
    }
    false
}
fn local_or_web_url(s: &str) -> Result<reqwest::Url> {
    reqwest::Url::parse(s)
        .ok()
        .filter(|u| {
            matches!(u.scheme(), "https" | "http")
                && u.has_host()
                && u.username().is_empty()
                && u.password().is_none()
        })
        .ok_or_else(|| err(400, "유효한 HTTP(S) 주소가 필요합니다."))
}
fn public_web_url(s: &str) -> Result<reqwest::Url> {
    let u = local_or_web_url(s)?;
    let host = u.host_str().unwrap_or("");
    if is_private_or_metadata_host(host) {
        return Err(err(400, "내부 네트워크 또는 로컬 주소에는 접근할 수 없습니다."));
    }
    Ok(u)
}
fn web_url(s: &str) -> Result<reqwest::Url> {
    if cfg!(test) || env("FIN_ALLOW_PRIVATE_URLS").as_deref() == Some("1") {
        local_or_web_url(s)
    } else {
        public_web_url(s)
    }
}
#[derive(Debug)]
struct Public(u16, &'static str);
impl std::fmt::Display for Public {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.1)
    }
}
impl std::error::Error for Public {}
fn err(n: u16, s: &'static str) -> anyhow::Error {
    Public(n, s).into()
}
fn explain(e: &anyhow::Error) -> &'static str {
    e.downcast_ref::<Public>()
        .map(|e| e.1)
        .unwrap_or("실행 결과를 확인할 수 없습니다.")
}
fn response(v: Result<V>) -> Response {
    match v {
        Ok(body) => Json(body).into_response(),
        Err(e) => {
            let n = e.downcast_ref::<Public>().map_or(500, |p| p.0);
            (
                StatusCode::from_u16(n).unwrap(),
                Json(json!({"error":explain(&e)})),
            )
                .into_response()
        }
    }
}
type Q = HashMap<String, String>;
fn bearer(h: &HeaderMap) -> &str {
    h.get("authorization")
        .and_then(|s| s.to_str().ok())
        .and_then(|x| x.strip_prefix("Bearer "))
        .unwrap_or("")
}
fn token_matches(primary: &str, extras: Option<&str>, candidate: &str) -> bool {
    if candidate.is_empty() {
        return false;
    }
    let mut ok = bool::from(primary.as_bytes().ct_eq(candidate.as_bytes()));
    if let Some(raw) = extras {
        for tok in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if bool::from(tok.as_bytes().ct_eq(candidate.as_bytes())) {
                ok = true;
            }
        }
    }
    ok
}

fn authorized(a: &App, h: &HeaderMap, q: &Q) -> bool {
    let extras = env("FIN_EXTRA_TOKENS");
    [bearer(h), q.get("token").map_or("", String::as_str)]
        .iter()
        .any(|s| token_matches(&a.token, extras.as_deref(), s))
}
fn host_of(url: &str) -> String {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let auth = rest.split(['/', '?', '#']).next().unwrap_or("");
    let auth = auth.rsplit('@').next().unwrap_or("");
    if let Some(v6) = auth.strip_prefix('[') {
        return format!("[{}]", v6.split(']').next().unwrap_or("")).to_ascii_lowercase();
    }
    auth.split(':').next().unwrap_or("").to_ascii_lowercase()
}
// Rejects DNS-rebinding and cross-site requests: the Host header must name this server.
fn host_allowed(a: &App, h: &HeaderMap) -> bool {
    let Some(host) = h.get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let host = host_of(host);
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]") || host == host_of(&a.base) {
        return true;
    }
    let mut ok = env("FIN_HOST")
        .map(|v| v.to_ascii_lowercase())
        .is_some_and(|v| v == host && !matches!(v.as_str(), "0.0.0.0" | "::" | "[::]"));
    ok |= env("FIN_ALLOWED_HOSTS").is_some_and(|l| {
        l.split(',')
            .any(|x| !x.trim().is_empty() && x.trim().to_ascii_lowercase() == host)
    });
    if !ok && let Ok(v) = a.v() {
        let u = txt(&v["publicBaseUrl"]);
        ok = !u.is_empty() && host_of(u) == host;
    }
    ok
}
fn origin_ok(a: &App, h: &HeaderMap) -> bool {
    match h.get("origin").and_then(|v| v.to_str().ok()) {
        None => true,
        Some(o) => {
            let want = h.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
            let got = o.split("://").nth(1).unwrap_or("").to_ascii_lowercase();
            host_allowed(a, h) && got == want.to_ascii_lowercase()
        }
    }
}
async fn socket(
    State(a): State<App>,
    headers: HeaderMap,
    Query(q): Query<Q>,
    ws: WebSocketUpgrade,
) -> Response {
    if !authorized(&a, &headers, &q) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !host_allowed(&a, &headers) || !origin_ok(&a, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut rx = a.events.subscribe();
    ws.on_upgrade(move |mut sock| async move{
 loop{tokio::select!{
 ev=rx.recv()=>{let s=match ev{Ok(s)=>s,Err(broadcast::error::RecvError::Lagged(_))=>json!({"type":"state_changed"}).to_string(),Err(_)=>break};if sock.send(Message::Text(s.into())).await.is_err(){break;}},
 msg=sock.recv()=>if matches!(msg,None|Some(Err(_))|Some(Ok(Message::Close(_)))){break;}
 }}
 })
}
async fn api_handler(
    State(a): State<App>,
    h: HeaderMap,
    method: Method,
    OriginalUri(uri): OriginalUri,
    Query(q): Query<Q>,
    body: Bytes,
) -> Response {
    let path = uri.path().strip_prefix("/api/").unwrap_or("");
    let peer = method == Method::POST && matches!(path, "a2a/negotiate" | "a2a/decision");
    let card = method == Method::GET && path == "a2a/card";
    if card {
        let v = match a.v() {
            Ok(v) => v,
            Err(e) => return response(Err(e)),
        };
        let url = if txt(&v["publicBaseUrl"]).is_empty() {
            a.base.clone()
        } else {
            txt(&v["publicBaseUrl"]).to_string()
        };
        return response(Ok(
            json!({"name":v["ownerName"],"endpointUrl":url,"protocol":"fin-a2a/v1"}),
        ));
    }
    if !peer {
        // Bearer header only: tokens in the query string end up in logs and referrers.
        if !authorized(&a, &h, &Q::new()) {
            return response(Err(err(401, "Unauthorized")));
        }
        if !host_allowed(&a, &h) {
            return response(Err(err(403, "Forbidden host")));
        }
    }
    let b = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice::<V>(&body) {
            Ok(v) if v.is_object() => v,
            _ => return response(Err(err(400, "잘못된 JSON입니다."))),
        }
    };
    if peer {
        return response(meeting::incoming(
            &a,
            &h,
            path.trim_start_matches("a2a/"),
            &b,
        ));
    }
    response(api::run(a, method.as_str(), path, &q, b).await)
}
async fn static_page(OriginalUri(uri): OriginalUri) -> Response {
    let path = match uri.path() {
        "/" => "index.html",
        p => p.trim_start_matches('/'),
    };
    if let Some((mime, data)) = asset(path) {
        (
            [
                ("content-type", mime),
                ("referrer-policy", "no-referrer"),
                ("x-content-type-options", "nosniff"),
            ],
            data,
        )
            .into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}
fn data_dir() -> PathBuf {
    if let Some(d) = env("FIN_DATA_DIR") {
        return d.into();
    }
    let base = env(if cfg!(windows) {
        "LOCALAPPDATA"
    } else {
        "XDG_DATA_HOME"
    })
    .map(PathBuf::from)
    .unwrap_or_else(|| {
        PathBuf::from(env("HOME").unwrap_or_else(|| ".".into())).join(".local/share")
    });
    base.join("fin-native")
}
#[tokio::main]
async fn main() -> Result<()> {
    let dir = data_dir();
    store::directory(&dir)?;
    let token_path = dir.join("token");
    let token = if let Some(s) = env("FIN_TOKEN") {
        s
    } else {
        if !token_path.exists() {
            store::create(
                &token_path,
                &format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                ),
            )?;
        }
        std::fs::read_to_string(&token_path)?.trim().to_owned()
    };
    anyhow::ensure!(
        token.len() >= 16,
        "Fin token must have at least 16 characters"
    );
    let host = env("FIN_HOST").unwrap_or_else(|| "127.0.0.1".into());
    let port = env("FIN_PORT")
        .as_deref()
        .unwrap_or("7900")
        .parse::<u16>()?;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    let addr = listener.local_addr()?;
    let base = format!(
        "http://{}",
        if addr.ip().is_unspecified() {
            std::net::SocketAddr::new(
                if addr.is_ipv6() {
                    std::net::Ipv6Addr::LOCALHOST.into()
                } else {
                    std::net::Ipv4Addr::LOCALHOST.into()
                },
                addr.port(),
            )
        } else {
            addr
        }
    );
    let a = Arc::new(Fin {
        tickets: Default::default(),
        telegram: Default::default(),
        advisor: team::load(),
        conn: Mutex::new(store::open(&dir)?),
        reef: reef::Tracker::open(&dir).unwrap_or_else(|_| {
            eprintln!("Invalid Reef config or queue. Tracking disabled.");
            None
        }),
        dir,
        token,
        base,
        events: broadcast::channel(64).0,
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        pending: Mutex::default(),
        turns: Mutex::default(),
        busy: Mutex::default(),
        browser: tokio::sync::Mutex::new(browser::Browser::default()),
        frame: Mutex::new(browser::idle()),
        devices: Mutex::new(json!([])),
    });
    booking::restore(&a)?;
    telegram::reload(&a)?;
    if env("FIN_PAUSE_AUTOMATION").as_deref() != Some("1") {
        jobs::start(a.clone())?;
        heartbeat::start(a.clone());
        twilio::resume(&a)?;
    }
    let router=Router::new().route("/api/health",get(|State(app):State<App>|async move{Json(json!({"ok":true,"service":"fin","version":env!("CARGO_PKG_VERSION"),"runtime":"rust","engine":"manta","manta":agent::status(&app)}))}))
 .route("/api/voice/twilio/twiml/{id}",post(twilio::xml)).route("/ws/twilio-media/{id}/{key}",get(twilio::media)).route("/api/{*path}",any(api_handler)).route("/ws",get(socket)).route("/mcp",post(agent::mcp)).fallback(get(static_page)).with_state(a.clone());
    println!(
        "Fin Rust listening on http://{addr} (data {})",
        a.dir.display()
    );
    if env("FIN_TOKEN").is_none() {
        // The login screen asks for this link; skip it for a token the operator chose.
        println!("Open: http://{addr}/?token={}", a.token);
    }
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
fn test_app(dir: &Path) -> App {
    Arc::new(Fin {
        dir: dir.into(),
        conn: Mutex::new(store::open(dir).unwrap()),
        base: "http://127.0.0.1".into(),
        token: id(),
        advisor: None,
        telegram: Default::default(),
        tickets: Default::default(),
        reef: None,
        events: broadcast::channel(64).0,
        http: reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(4))
            .build()
            .unwrap(),
        pending: Default::default(),
        turns: Default::default(),
        busy: Default::default(),
        browser: Default::default(),
        frame: Mutex::new(browser::idle()),
        devices: Mutex::new(json!([])),
    })
}
#[cfg(test)]
async fn serve_test(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

#[cfg(test)]
#[test]
fn multi_token_auth_matches_primary_and_rotated_extra_tokens() {
    assert!(token_matches("primary-tok", Some("rot-1, rot-2"), "primary-tok"));
    assert!(token_matches("primary-tok", Some("rot-1, rot-2"), "rot-2"));
    assert!(!token_matches("primary-tok", Some("rot-1, rot-2"), "wrong"));
    assert!(!token_matches("primary-tok", Some("rot-1, rot-2"), ""));
}

#[cfg(test)]
#[test]
fn public_web_url_blocks_ssrf_loopback_private_and_metadata() {
    assert!(public_web_url("https://example.com/menu").is_ok());
    for bad in [
        "http://127.0.0.1:8343/v1/models",
        "http://localhost:7900/api/state",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal",
        "http://172.16.0.1/admin",
        "http://192.168.1.1/router",
        "http://[::1]:8340/api/traces",
        "http://[::ffff:169.254.169.254]/latest",
        "http://0.0.0.0:80/",
        "file:///etc/passwd",
    ] {
        assert!(public_web_url(bad).is_err(), "expected SSRF rejection for {bad}");
    }
}
