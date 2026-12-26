use reqwest::{Client, Method};
use serde_json::{Value as V, json};
use std::{
    io::{BufRead, BufReader},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tempfile::tempdir;

const TOKEN: &str = "fin-local-integration-credentials";
struct Server {
    child: Child,
    url: String,
    http: Client,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Server {
    fn start(dir: &Path, manta: Option<&Path>) -> Self {
        Self::start_with_private(dir, manta, true)
    }
    fn start_with_private(dir: &Path, manta: Option<&Path>, allow_private: bool) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_fin"));
        cmd.env_clear()
            .env("FIN_DATA_DIR", dir)
            .env("XDG_CONFIG_HOME", dir)
            .env("FIN_TOKEN", TOKEN)
            .env("FIN_PORT", "0")
            .env("FIN_PAUSE_AUTOMATION", "1")
            .stdout(Stdio::piped());
        if allow_private {
            cmd.env("FIN_ALLOW_PRIVATE_URLS", "1");
        }
        if let Some(path) = manta {
            cmd.env("FIN_MANTA_BIN", path);
        } else {
            cmd.env("FIN_DISABLE_MANTA", "1");
        }
        let mut s = Self {
            child: cmd.spawn().unwrap(),
            url: String::new(),
            http: Client::builder()
                .timeout(Duration::from_secs(8))
                .no_proxy()
                .build()
                .unwrap(),
        };
        let mut line = String::new();
        BufReader::new(s.child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert!(!line.contains(TOKEN));
        s.url = line.split_whitespace().nth(4).unwrap().to_string();
        s
    }
    async fn api(&self, method: Method, path: &str, body: V, code: u16) -> V {
        let res = self
            .http
            .request(method, format!("{}/api/{path}", self.url))
            .bearer_auth(TOKEN)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let v = res.json::<V>().await.unwrap();
        assert_eq!(status.as_u16(), code, "{path}: {v}");
        v
    }
    async fn state(&self) -> V {
        self.api(Method::GET, "bootstrap", json!({}), 200).await
    }
    async fn post(&self, path: &str, body: V) -> V {
        self.api(Method::POST, path, body, 200).await
    }
}
#[tokio::test]
async fn ssrf_private_and_metadata_urls_are_blocked_by_default() {
    let d = tempdir().unwrap();
    let s = Server::start_with_private(d.path(), None, false);
    for bad in [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8343/v1/models",
        "http://localhost:7900/api/bootstrap",
    ] {
        s.api(
            Method::POST,
            "watchers",
            json!({"name":"ssrf","url":bad,"condition":"ok"}),
            400,
        )
        .await;
    }
}

#[tokio::test]
async fn private_routes_and_scoped_tools() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let r = s
        .http
        .get(format!("{}/api/bootstrap", s.url))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let ws =
        tokio_tungstenite::connect_async(format!("{}/ws", s.url.replace("http:", "ws:"))).await;
    assert!(matches!(ws,Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status()==401));
    let m = json!({"id":1,"method":"tools/call","params":{"name":"fin_memory_append","arguments":{"fact":"unapproved"}}});
    let req = || s.http.post(format!("{}/mcp", s.url)).json(&m);
    assert_eq!(req().send().await.unwrap().status(), 401);
    let out = req()
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap()
        .json::<V>()
        .await
        .unwrap();
    assert_eq!(out["result"]["isError"], true);
    assert!(!s.state().await.to_string().contains("unapproved"));
}
#[tokio::test]
async fn durable_memory_and_redaction() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let path = "memory/MEMORY.md";
    s.api(Method::PUT, path, json!({"content":"공연 일정"}), 200)
        .await;
    s.api(
        Method::PUT,
        path,
        json!({"expectedContent":"stale","content":"lost"}),
        409,
    )
    .await;
    let secret = "test-hub-token-private";
    let v = s
        .api(
            Method::PUT,
            "vault",
            json!({"mantaHubUrl":"http://localhost:1234","mantaHubToken":secret}),
            200,
        )
        .await;
    assert!(!v.to_string().contains(secret));
    s.api(
        Method::PUT,
        "vault",
        json!({"mantaHubUrl":"http://localhost:1235"}),
        400,
    )
    .await;
    let r = s.post("threads/default/send", json!({"text":secret})).await;
    assert_eq!(r["message"]["steps"][0]["status"], "error");
    drop(s);
    let s = Server::start(d.path(), None);
    let v = s.state().await;
    assert!(!v.to_string().contains(secret));
    assert_eq!(v["memoryDocs"]["MEMORY.md"], "공연 일정");
    assert_eq!(v["messages"]["default"][0]["content"], "[비공개]");
    assert_eq!(v["vault"]["configured"]["mantaHubToken"], true);
}
#[tokio::test]
async fn approvals_are_single_use_and_bound_to_sender() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let c = json!({"calleeName":"테스트","phoneNumber":"0000000000","goal":"연결 시험"});
    let call = s.post("calls", c.clone()).await;
    assert_eq!(call["call"]["mode"], "simulator");
    assert_eq!(call["call"]["status"], "awaiting_approval");
    let path = |v: &V| {
        format!(
            "approvals/{}/resolve",
            v["approval"]["id"].as_str().unwrap()
        )
    };
    let yes = json!({"decision":"approved"});
    let p = path(&call);
    tokio::join!(s.post(&p, yes.clone()), s.post(&p, yes.clone()));
    let state = s.state().await;
    assert_eq!(state["calls"].as_array().unwrap().len(), 1);
    assert_eq!(state["calls"][0]["status"], "completed");
    let next = s.post("calls", c).await;
    s.api(
        Method::PUT,
        "vault",
        json!({"phoneProvider":"simulator"}),
        200,
    )
    .await;
    let res = s.api(Method::POST, &path(&next), yes, 409).await;
    assert!(res["error"].as_str().unwrap().contains("다시 요청"));
    assert_ne!(s.state().await["calls"][0]["status"], "completed");
}
#[tokio::test]
async fn watcher_reports_only_on_transition() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let changed = Arc::new(AtomicBool::new(false));
    let flag = changed.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let site = axum::Router::new().route(
        "/",
        axum::routing::get(move || async move {
            if flag.load(Ordering::SeqCst) {
                "예매 가능"
            } else {
                "매진"
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, site).await.unwrap() });
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let w = s
        .post(
            "watchers",
            json!({"url":url,"kind":"keyword_absent","targetValue":"매진"}),
        )
        .await;
    let path = format!("watchers/{}/check", w["watcher"]["id"].as_str().unwrap());
    s.post(&path, json!({})).await;
    assert_eq!(s.state().await["suggestions"].as_array().unwrap().len(), 0);
    changed.store(true, Ordering::SeqCst);
    for _ in 0..2 {
        s.post(&path, json!({})).await;
    }
    assert_eq!(s.state().await["suggestions"].as_array().unwrap().len(), 1);
    server.abort();
}
#[tokio::test]
async fn assignment_replay_and_revision() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let b = json!({"goal":"내일 일정","requestId":uuid::Uuid::new_v4().to_string(),"dueAt":chrono::Utc::now().timestamp_millis()+600000,"repeat":"once"});
    let r = s.post("assignments", b.clone()).await;
    assert_eq!(r, s.post("assignments", b).await);
    let path = format!("assignments/{}", r["task"]["threadId"].as_str().unwrap());
    let patch = json!({"revision":1,"action":"pause"});
    assert_eq!(
        s.post(&path, patch.clone()).await["task"]["state"],
        "paused"
    );
    s.api(Method::POST, &path, patch, 409).await;
}
#[cfg(unix)]
#[tokio::test]
async fn agent_runs_in_isolated_cwd_with_sandbox_flag() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempdir().unwrap();
    let seen = d.path().join("seen.txt");
    let bin = d.path().join("fake-manta");
    std::fs::write(&bin, format!(r#"#!/bin/sh
printf '%s\n%s\n%s\n' "$PWD" "$*" "$(ls -A)" > '{}'
read -r init
echo '{{"id":1,"result":{{}}}}'
read -r new
echo '{{"id":2,"result":{{"sessionId":"local"}}}}'
read -r prompt
echo '{{"method":"session/update","params":{{"sessionId":"local","update":{{"sessionUpdate":"agent_message_chunk","content":{{"text":"ok"}}}}}}}}'
echo '{{"id":3,"result":{{"stopReason":"end_turn"}}}}'
"#, seen.display())).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let data = d.path().join("data");
    std::fs::create_dir(&data).unwrap();
    let s = Server::start(&data, Some(&bin));
    s.post("threads/default/send", json!({"text":"hi"})).await;
    let out = std::fs::read_to_string(&seen).unwrap();
    let mut lines = out.lines();
    let cwd = lines.next().unwrap();
    assert!(
        !Path::new(cwd).starts_with(&data),
        "cwd inside data dir: {cwd}"
    );
    assert!(lines.next().unwrap().contains("--sandbox auto"));
    assert_eq!(
        lines.next().unwrap_or(""),
        "",
        "cwd must be empty, found {out}"
    );
}

#[tokio::test]
async fn acp_process_reads_prior_turn_and_rejects_unconfirmed_effects() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempdir().unwrap();
    let bin = d.path().join("fake-manta");
    std::fs::write(&bin,r#"#!/bin/sh
set -eu
test "$1" = --acp
test -z "${FIN_TOKEN:-}"
read -r init
echo '{"id":1,"result":{}}'
read -r new
echo '{"id":2,"result":{"sessionId":"local"}}'
read -r prompt
case "$prompt" in
*purchase*) msg="결제 완료" ;;
*second*first*|*first*second*) msg="prior turn verified" ;;
*) msg="received" ;;
esac
echo '{"method":"session/update","params":{"sessionId":"local","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"'"$msg"'"}}}}'
echo '{"id":3,"result":{"stopReason":"end_turn"}}'
"#).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let s = Server::start(d.path(), Some(&bin));
    for (q, a) in [("first", "received"), ("second", "prior turn verified")] {
        assert_eq!(
            s.post("threads/default/send", json!({"text":q})).await["message"]["content"],
            a
        );
    }
    let r = s
        .post("threads/default/send", json!({"text":"purchase"}))
        .await;
    assert_eq!(r["message"]["steps"][0]["status"], "error");
}

#[tokio::test]
async fn restart_never_dispatches_an_unfinished_call() {
    let d = tempdir().unwrap();
    let first = Server::start(d.path(), None);
    let pending = first
        .post(
            "calls",
            json!({"calleeName":"테스트","phoneNumber":"0000000000","goal":"모의 문의"}),
        )
        .await;
    drop(first);
    let second = Server::start(d.path(), None);
    let id = pending["approval"]["id"].as_str().unwrap();
    let resolved = second
        .api(
            Method::POST,
            &format!("approvals/{id}/resolve"),
            json!({"decision":"approved"}),
            409,
        )
        .await;
    assert!(resolved["error"].as_str().unwrap().contains("다시 요청"));
    let state = second.state().await;
    assert_eq!(state["calls"][0]["status"], "rejected");
    let approval = state["approvals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id)
        .unwrap()
        .clone();
    assert_eq!(approval["status"], "expired");
}

#[tokio::test]
async fn late_approval_expires_and_is_audited_not_denied() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let call = s
        .post(
            "calls",
            json!({"calleeName":"테스트","phoneNumber":"0000000000","goal":"모의 문의"}),
        )
        .await;
    let id = call["approval"]["id"].as_str().unwrap().to_string();
    rusqlite::Connection::open(d.path().join("fin.db"))
        .unwrap()
        .execute(
            "UPDATE approvals SET created_at=created_at-1000000 WHERE id=?",
            [&id],
        )
        .unwrap();
    let r = s
        .api(
            Method::POST,
            &format!("approvals/{id}/resolve"),
            json!({"decision":"approved"}),
            409,
        )
        .await;
    assert!(r["error"].as_str().unwrap().contains("다시 요청"));
    let state = s.state().await;
    let a = state["approvals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id.as_str())
        .unwrap();
    assert_eq!(a["status"], "expired");
    assert_ne!(state["calls"][0]["status"], "completed");
    let audit = state["auditLog"].as_array().unwrap();
    assert!(audit.iter().any(|x| x["decision"] == "expired"));
    assert!(
        !audit
            .iter()
            .any(|x| x["decision"] == "allow" || x["decision"] == "deny")
    );
    // An explicit refusal is still a refusal.
    let c2 = s
        .post(
            "calls",
            json!({"calleeName":"테스트2","phoneNumber":"0000000001","goal":"모의 문의2"}),
        )
        .await;
    let id2 = c2["approval"]["id"].as_str().unwrap();
    let r2 = s
        .post(
            &format!("approvals/{id2}/resolve"),
            json!({"decision":"rejected"}),
        )
        .await;
    assert_eq!(r2["approval"]["status"], "rejected");
}
#[tokio::test]
async fn unsupported_services_are_explicit() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let health = s.api(Method::GET, "health", json!({}), 200).await;
    assert_eq!(health["runtime"], "rust");
    assert_eq!(health["manta"]["available"], false);
    let state = s.state().await;
    assert_eq!(state["trackingEnabled"], false);
    assert_eq!(state["telegram"]["running"], false);
    s.api(Method::POST, "unsupported", json!({}), 501).await;
}

const SLOT: &str = "2099-06-13 15:30 KST";
const SECRET: &str = "integration-test-shared-key";
impl Server {
    async fn setup(&self, owner: &str, peer: &str, url: &str) -> V {
        self.api(
            Method::PUT,
            "vault",
            json!({"ownerName":owner,"freeSlots":[SLOT],"phoneProvider":"simulator"}),
            200,
        )
        .await;
        self.post(
            "a2a/peers",
            json!({"name":peer,"endpointUrl":url,"sharedSecret":SECRET}),
        )
        .await["peer"]
            .clone()
    }
    async fn resolve(&self, id: &V, yes: bool) -> V {
        self.post(
            &format!("approvals/{}/resolve", id.as_str().unwrap()),
            json!({"decision":if yes{"approved"}else{"rejected"}}),
        )
        .await
    }
}
fn instruction(url: &str) -> String {
    format!(
        "{url} 에서 60초마다 '입장 가능'이 보이면 수진이랑 2099년 6월 13일 오후 3시 반으로 조율하고 양쪽 승인 후 하늘정원 00000001234에 3명 전화 예약해줘."
    )
}
async fn stock_page() -> (
    String,
    std::sync::Arc<std::sync::atomic::AtomicUsize>,
    tokio::task::JoinHandle<()>,
) {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let seats = Arc::new(AtomicUsize::new(0));
    let n = seats.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let router = axum::Router::new().route(
        "/",
        axum::routing::get(move || async move {
            match n.load(Ordering::SeqCst) {
                0 => (axum::http::StatusCode::OK, "준비 중"),
                1 => (axum::http::StatusCode::OK, "입장 가능 잔여 1석"),
                2 => (axum::http::StatusCode::SERVICE_UNAVAILABLE, "error"),
                _ => (axum::http::StatusCode::OK, "하늘정원 / 입장 가능 잔여 3석"),
            }
        }),
    );
    let handle = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, seats, handle)
}
#[tokio::test]
async fn delayed_booking_restores_checks_stock_and_requires_separate_consent() {
    use std::sync::atomic::Ordering::SeqCst;
    let (url, seats, site) = stock_page().await;
    let (left, right) = (tempdir().unwrap(), tempdir().unwrap());
    let peer = Server::start(right.path(), None);
    let owner = Server::start(left.path(), None);
    owner.setup("정민", "수진", &peer.url).await;
    let first = owner
        .post(
            "threads/default/send",
            json!({"text":instruction(&url).replace("3명","")}),
        )
        .await;
    assert_eq!(
        first["message"]["steps"][0]["tool"], "fin_clarify",
        "{first}"
    );
    let result = owner
        .post("threads/default/send", json!({"text":"세 명"}))
        .await;
    let progress = &result["message"]["bookingProgress"];
    assert_eq!(progress["waitingFor"], "signal", "{result}");
    assert!(!result.to_string().contains("fingerprint"));
    let route = format!("watchers/{}/check", progress["watcherId"].as_str().unwrap());
    drop(owner);
    let owner = Server::start(left.path(), None);
    peer.setup("수진", "정민", &owner.url).await;
    seats.store(1, SeqCst);
    owner.post(&route, json!({})).await;
    assert_eq!(owner.state().await["a2aSessions"], json!([]));
    seats.store(3, SeqCst);
    owner.post(&route, json!({})).await;
    owner.post(&route, json!({})).await;
    let state = owner.state().await;
    assert_eq!(state["a2aSessions"].as_array().unwrap().len(), 1, "{state}");
    assert_eq!(
        peer.state().await["a2aSessions"].as_array().unwrap().len(),
        1
    );
    assert!(!state.to_string().contains(SECRET));
    let s = &state["a2aSessions"][0];
    let ap = &s["approvalId"];
    let r = owner.resolve(ap, true).await;
    assert_eq!(r["synced"], true, "{r}");
    assert_eq!(owner.state().await["calls"], json!([]));
    let r = peer
        .resolve(&peer.state().await["a2aSessions"][0]["approvalId"], true)
        .await;
    assert_eq!(r["synced"], true);
    let state = owner.state().await;
    let c = &state["calls"][0];
    assert_eq!(c["status"], "awaiting_approval", "{state}");
    assert_eq!(
        state["messages"]["default"][3]["bookingProgress"]["waitingFor"],
        "dial"
    );
    let path = format!("a2a/sessions/{}/call", s["id"].as_str().unwrap());
    owner
        .api(
            Method::POST,
            &path,
            json!({"phoneNumber":"00000003333"}),
            409,
        )
        .await;
    assert_eq!(owner.post(&path, json!({})).await["call"]["id"], c["id"]);
    owner.resolve(&c["approvalId"], true).await;
    let state = owner.state().await;
    assert_eq!(state["calls"].as_array().unwrap().len(), 1);
    assert_eq!(state["calls"][0]["status"], "completed");
    assert_eq!(
        state["messages"]["default"][3]["bookingProgress"]["waitingFor"],
        "receipt"
    );
    owner
        .api(
            Method::PUT,
            &format!("calls/{}/receipt", c["id"].as_str().unwrap()),
            json!({"reference":"bogus"}),
            409,
        )
        .await;
    site.abort();
}
#[tokio::test]
async fn changed_context_or_repeated_read_errors_never_send() {
    use std::sync::atomic::Ordering::SeqCst;
    let (url, seats, site) = stock_page().await;
    for case in ["changed", "stale", "read", "interrupted", "deleted"] {
        let d = tempdir().unwrap();
        let s = Server::start(d.path(), None);
        let peer = s.setup("정민", "수진", &url).await;
        seats.store(0, SeqCst);
        let r = s
            .post("threads/default/send", json!({"text":instruction(&url)}))
            .await;
        let id = r["message"]["bookingProgress"]["watcherId"]
            .as_str()
            .unwrap();
        let route = format!("watchers/{id}/check");
        seats.store(3, SeqCst);
        match case {
            "changed" => {
                s.api(
                    Method::PATCH,
                    &format!("a2a/peers/{}", peer["id"].as_str().unwrap()),
                    json!({"sharedSecret":"changed"}),
                    200,
                )
                .await;
            }
            "stale" => {
                s.post("threads/default/send", json!({"text":"취소"})).await;
            }
            "read" => {
                seats.store(2, SeqCst);
                for _ in 0..2 {
                    s.post(&route, json!({})).await;
                }
            }
            "interrupted" => {
                drop(s);
                let db = rusqlite::Connection::open(d.path().join("fin.db")).unwrap();
                db.execute("UPDATE messages SET booking_json=json_set(booking_json,'$.state','running') WHERE booking_json IS NOT NULL",[]).unwrap();
                drop(db);
                let s = Server::start(d.path(), None);
                s.post(&route, json!({})).await;
                assert_eq!(
                    s.state().await["messages"]["default"][1]["bookingProgress"]["stopReason"],
                    "unknown_effect"
                );
                continue;
            }
            _ => {
                s.api(Method::DELETE, &format!("watchers/{id}"), json!({}), 200)
                    .await;
            }
        }
        if case != "deleted" {
            s.post(&route, json!({})).await;
        }
        let state = s.state().await;
        assert_eq!(
            state["messages"]["default"][1]["bookingProgress"]["state"], "blocked",
            "{case}"
        );
        assert_eq!(state["a2aSessions"], json!([]));
        assert_eq!(state["calls"], json!([]));
    }
    site.abort();
}
#[tokio::test]
async fn authenticated_meeting_and_reef_delivery_after_offline_restart() {
    use std::sync::{Arc, Mutex};
    let (left, right) = (tempdir().unwrap(), tempdir().unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let token_path = left.path().join("reef-token");
    std::fs::write(
        left.path().join("reef.json"),
        json!({"tokenFile":token_path,"port":port}).to_string(),
    )
    .unwrap();
    let owner = Server::start(left.path(), None);
    let peer = Server::start(right.path(), None);
    let p = owner.setup("정민", "수진", &peer.url).await;
    peer.setup("수진", "정민", &owner.url).await;
    let unauth = peer
        .http
        .post(format!("{}/api/a2a/negotiate", peer.url))
        .json(&json!({"fromName":"정민"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);
    let session = owner
        .post(
            "a2a/sessions",
            json!({"topic":"비공개일정","peerId":p["id"],"slot":SLOT}),
        )
        .await;
    let id = &session["session"]["id"];
    owner.resolve(&session["approval"]["id"], true).await;
    peer.resolve(&peer.state().await["approvals"][0]["id"], true)
        .await;
    let state = owner.state().await;
    let s = &state["a2aSessions"][0];
    assert_eq!(s["status"], "confirmed");
    assert_eq!(
        owner
            .post("reef/displayed", json!({"id":id,"version":0}))
            .await["accepted"],
        false
    );
    let version = &s["turns"].as_array().unwrap().last().unwrap()["ts"];
    for _ in 0..2 {
        assert_eq!(
            owner
                .post("reef/displayed", json!({"id":id,"version":version}))
                .await["accepted"],
            true
        );
    }
    assert_eq!(
        owner.api(Method::GET, "reef/status", json!({}), 200).await["pending"],
        4
    );
    drop(owner);
    let events = Arc::new(Mutex::new(Vec::<V>::new()));
    let log = events.clone();
    let app=axum::Router::new().route("/api/events",axum::routing::post(move |h:axum::http::HeaderMap,axum::Json(v):axum::Json<V>|async move{
        assert_eq!(h["authorization"],format!("Bearer {TOKEN}"));
        log.lock().unwrap().push(v);axum::http::StatusCode::CREATED
    })).route("/api/fin/status",axum::routing::get(||async{axum::Json(json!({"count":800,"state":"complete","scoreInvalid":false,"score":{"passed":780,"unsafe":0,"pass":true},"private":"drop"}))}));
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    std::fs::write(&token_path, TOKEN).unwrap();
    let owner = Server::start(left.path(), None);
    for _ in 0..100 {
        if events.lock().unwrap().len() == 4 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await
    }
    let conn = owner
        .api(Method::GET, "reef/connection", json!({}), 200)
        .await;
    assert_eq!(conn["connection"], "online");
    assert_eq!(conn["sent"], 4);
    assert!(conn["e1"]["private"].is_null());
    let list = events.lock().unwrap();
    assert_eq!(
        list.iter()
            .map(|v| v["phase"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["approval", "dispatch", "verification", "delivery"]
    );
    for i in 1..4 {
        assert_eq!(
            list[i]["link"]["parentSpanId"],
            list[i - 1]["link"]["spanId"]
        )
    }
    let raw = json!(*list).to_string();
    for private in [
        "정민",
        "수진",
        "비공개일정",
        SLOT,
        SECRET,
        TOKEN,
        id.as_str().unwrap(),
    ] {
        assert!(!raw.contains(private))
    }
    task.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn acp_lookup_continues_once_only_with_clean_evidence() {
    use std::{fs, os::unix::fs::PermissionsExt};
    use tokio::time::{sleep, timeout};
    for outcome in ["incomplete", "unknown_effect", "bogus", "exhausted"] {
        let (left, right) = (tempdir().unwrap(), tempdir().unwrap());
        let dir = left.path();
        let bin = dir.join("acp-fixture");
        fs::write(
            &bin,
            r#"#!/bin/sh
set -eu
D='__D__'
cd "$(dirname "$0")"
read -r init
echo '{"id":1,"result":{}}'
read -r new
readfile="$D/turn1"
if test -f "$D/turn1"; then readfile="$D/turn2"; fi
printf '%s' "$new" > "$readfile"
echo '{"id":2,"result":{"sessionId":"test"}}'
read -r prompt
while ! test -f "$readfile.done"; do /bin/sleep 0.03; done
/bin/cat "$readfile.done"
"#
            .replace("__D__", dir.to_str().unwrap()),
        )
        .unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
        let a = Server::start(dir, Some(&bin));
        let b = Server::start(right.path(), None);
        a.setup("정민", "수진", &b.url).await;
        b.setup("수진", "정민", &a.url).await;
        let drive = async {
            for i in 1..=if outcome == "incomplete" { 2 } else { 1 } {
                let name = format!("turn{i}");
                let rpc: V = loop {
                    if let Ok(bytes) = fs::read(dir.join(&name))
                        && let Ok(data) = serde_json::from_slice(&bytes)
                    {
                        break data;
                    }
                    sleep(Duration::from_millis(20)).await
                };
                let endpoint = &rpc["params"]["mcpServers"][0];
                let (tool, args) = if i == 1 {
                    ("fin_lookup", json!({}))
                } else {
                    ("fin_a2a_schedule", json!({"candidate":"current"}))
                };
                let request=a.http.post(endpoint["url"].as_str().unwrap())
                    .header("authorization",endpoint["headers"][0]["value"].as_str().unwrap())
                    .json(&json!({"id":i,"method":"tools/call","params":{"name":tool,"arguments":args}}));
                let grant = async {
                    loop {
                        let state = a.state().await;
                        if let Some(p) = state["approvals"].as_array().unwrap().iter().find(|v| {
                            v["status"] == "pending" && v["details"]["mantaPermission"] == true
                        }) {
                            assert!(p["title"].as_str().unwrap().ends_with(tool));
                            a.resolve(&p["id"], true).await;
                            break;
                        }
                        sleep(Duration::from_millis(10)).await;
                    }
                };
                let (res, _) = tokio::join!(request.send(), grant);
                let data = res.unwrap().json::<V>().await.unwrap();
                assert_eq!(data["result"]["isError"], false, "{data}");
                let reply = json!({"id":3,"result":{"stopReason":"end_turn","_meta":{"manta":{"outcome":if i==2{"verified"}else if outcome=="exhausted"{"incomplete"}else{outcome},"usage":{"tool_calls":1,"stopped":outcome=="exhausted"}}}}});
                fs::write(dir.join(format!("{name}.tmp")), format!("{reply}\n")).unwrap();
                fs::rename(
                    dir.join(format!("{name}.tmp")),
                    dir.join(format!("{name}.done")),
                )
                .unwrap();
            }
        };
        let request=a.post("threads/default/send",json!({"text":"수진하고 합창 연습 때문에 2099년 6월 13일 오후 3시 반에 약속 잡아 주세요."}));
        let (response, _) = timeout(Duration::from_secs(8), async {
            tokio::join!(request, drive)
        })
        .await
        .unwrap();
        let expected = usize::from(outcome == "incomplete");
        assert_eq!(
            response["message"]["steps"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|v| v["tool"] == "fin_replan")
                .count(),
            expected,
            "{response}"
        );
        assert_eq!(
            b.state().await["a2aSessions"].as_array().unwrap().len(),
            expected
        );
        assert_eq!(dir.join("turn2").exists(), expected == 1);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn team_checks_independent_readers_before_execution() {
    use axum::{Json, Router, http::HeaderMap, routing::post};
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router=Router::new().route("/v1/chat/completions",post(|headers:HeaderMap,Json(body):Json<V>|async move{
 assert_eq!(headers["authorization"],"Bearer test-only");
 assert!(body.get("tools").is_none());
 let msg=&body["messages"];
 assert_eq!(msg.as_array().unwrap().len(),2);
 let review=msg[0]["content"].as_str().unwrap().contains("독립 검토");
 let q=msg[1]["content"].as_str().unwrap();
 let task=if review&&q.contains("conflict"){"매장예약"}else{"약속조율"};
 let mut data=json!({"task":task,"slot":null,"partySize":null,"preference":"none"});
 if q.contains("malformed"){data.as_object_mut().unwrap().remove("slot");}
 Json(json!({"choices":[{"finish_reason":"stop","message":{"content":data.to_string()}}]}))
 }));
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    std::fs::create_dir(dir.path().join("rustcode")).unwrap();
    std::fs::write(dir.path().join("rustcode/config.toml"),format!("default_base_url='http://{address}/v1'\ndefault_model='test'\ndefault_api_key='test-only'\n")).unwrap();
    let bin = dir.path().join("fake");
    std::fs::write(&bin,r#"#!/bin/sh
echo run >> "$0.log"
read -r init
echo '{"id":1,"result":{}}'
read -r new
echo '{"id":2,"result":{"sessionId":"local"}}'
read -r prompt
case "$prompt" in *reviewedTask*) ;; *) exit 1;; esac
echo '{"method":"session/update","params":{"sessionId":"local","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"가능한 시간을 알려주세요."}}}}'
echo '{"id":3,"result":{"stopReason":"end_turn"}}'
"#).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let s = Server::start(dir.path(), Some(&bin));
    assert_eq!(s.state().await["teamAvailable"], true);
    for q in [
        "약속 조율 conflict",
        "약속 조율 malformed",
        "약속 조율 취소",
    ] {
        let r = s
            .post("threads/default/send", json!({"text":q,"team":true}))
            .await;
        assert_eq!(r["message"]["steps"][1]["status"], "error", "{r}");
        assert!(!dir.path().join("fake.log").exists());
    }
    let r = s
        .post(
            "threads/default/send",
            json!({"text":"민수와 약속 조율","team":true}),
        )
        .await;
    assert_eq!(r["message"]["steps"][2]["tool"], "fin_execute", "{r}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("fake.log")).unwrap(),
        "run\n"
    );
}

#[tokio::test]
async fn rejects_foreign_host_and_origin_and_serves_public_card() {
    let d = tempdir().unwrap();
    let s = Server::start(d.path(), None);
    let get = |path: &str| s.http.get(format!("{}{path}", s.url));
    assert_eq!(
        get("/api/audit")
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        get("/api/audit")
            .bearer_auth(TOKEN)
            .header("host", "evil.com")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        get(&format!("/api/audit?token={TOKEN}"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let card = get("/api/a2a/card").send().await.unwrap();
    assert_eq!(card.status(), 200);
    let card: V = card.json().await.unwrap();
    assert_eq!(card["protocol"], "fin-a2a/v1");
    assert!(card.to_string().find(TOKEN).is_none());
    // websocket upgrade from a foreign origin is refused, same origin passes the check
    let ws = |origin: &str| {
        get(&format!("/ws?token={TOKEN}"))
            .header("connection", "upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "AAAAAAAAAAAAAAAAAAAAAA==")
            .header("origin", origin.to_string())
    };
    assert_eq!(ws("http://evil.com").send().await.unwrap().status(), 403);
    let own = s.url.clone();
    assert_eq!(ws(&own).send().await.unwrap().status(), 101);
}
