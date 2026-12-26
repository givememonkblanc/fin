//! Durable, opt-in telemetry. The delivery worker never has a Fin action handle.
use crate::*;
use hmac::{Hmac, Mac};
use rusqlite::OptionalExtension;
use sha2::Sha256;
use std::sync::atomic::{AtomicU64, Ordering};

pub struct Tracker {
    queue: Mutex<Connection>,
    key: String,
    port: u16,
    token: PathBuf,
    client: reqwest::Client,
    notify: tokio::sync::Notify,
    error: Mutex<Option<&'static str>>,
    dropped: AtomicU64,
}
impl Tracker {
    pub fn open(dir: &Path) -> Result<Option<Arc<Self>>> {
        let config = dir.join("reef.json");
        if !config.exists() {
            return Ok(None);
        }
        let cfg: V = serde_json::from_slice(&std::fs::read(config)?)?;
        let token = PathBuf::from(req(&cfg, "tokenFile")?);
        let port = u16::try_from(cfg["port"].as_u64().context("port")?)?;
        anyhow::ensure!(token.is_absolute() && port != 0, "invalid reef config");
        let path = dir.join("reef.db");
        if !path.exists() {
            store::create(&path, "")?;
        }
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, secret TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS starts (action TEXT PRIMARY KEY, ts INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT DEFAULT 'pending');
        CREATE INDEX IF NOT EXISTS event_state ON events(state);
        INSERT OR IGNORE INTO identity VALUES(1,lower(hex(randomblob(32))));")?;
        let key = db.query_row("SELECT secret FROM identity WHERE id=1", [], |r| r.get(0))?;
        let tracker = Arc::new(Self {
            queue: Mutex::new(db),
            key,
            token,
            port,
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(2))
                .build()?,
            notify: Default::default(),
            error: Default::default(),
            dropped: Default::default(),
        });
        tokio::spawn(tracker.clone().drain());
        Ok(Some(tracker))
    }
    fn id(&self, parts: V) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.key.as_bytes()).unwrap();
        mac.update(parts.to_string().as_bytes());
        let s = format!("{:x}", mac.finalize().into_bytes());
        format!(
            "{}-{}-8{}-a{}-{}",
            &s[..8],
            &s[8..12],
            &s[13..16],
            &s[17..20],
            &s[20..32]
        )
    }
    fn credentials(&self) -> Option<String> {
        std::fs::read_to_string(&self.token)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|s| s.len() >= 24)
    }
    fn status(&self) -> Result<V> {
        let mut out = json!({"enabled":true,"sent":0,"failed":0,"pending":0,"dropped":self.dropped.load(Ordering::Relaxed),"error":*self.error.lock().unwrap()});
        for row in store::rows(
            &self.queue.lock().unwrap(),
            "SELECT state,count(*) AS n FROM events GROUP BY state",
            [],
        )? {
            if let Some(k @ ("sent" | "failed" | "pending")) = row["state"].as_str() {
                out[k] = row["n"].clone()
            }
        }
        Ok(out)
    }
    fn save(&self, id: &str, body: V) -> Result<()> {
        let db = self.queue.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO events(id,body) VALUES(?,?)",
            params![id, body.to_string()],
        )?;
        let cutoff: i64 = tx.query_row("SELECT max(rowid)-10000 FROM events", [], |r| r.get(0))?;
        if cutoff > 0 {
            let n = tx.execute(
                "DELETE FROM events WHERE rowid<=? AND state='pending'",
                [cutoff],
            )?;
            self.dropped.fetch_add(n as u64, Ordering::Relaxed);
            tx.execute("DELETE FROM events WHERE rowid<=?", [cutoff])?;
        }
        tx.commit()?;
        self.notify.notify_one();
        Ok(())
    }
    fn prior(&self, id: &str) -> Result<V> {
        let body: Option<String> = self
            .queue
            .lock()
            .unwrap()
            .query_row("SELECT body FROM events WHERE id=?", [id], |r| r.get(0))
            .optional()?;
        Ok(serde_json::from_str(body.as_deref().unwrap_or("null"))?)
    }
    fn link(&self, c: &V) -> V {
        let b = &c["booking"];
        let q = &c["inquiry"];
        let target = if q.is_object() {
            json!([
                "inquiry",
                c["calleeName"],
                c["phoneNumber"],
                c["goal"],
                c["mode"],
                q["slot"],
                q["partySize"],
                q["seating"]
            ])
        } else if c["peerName"].is_string() {
            json!([
                "meeting",
                c["peerName"],
                c["topic"],
                c["proposedSlot"],
                c["proposedVenue"]
            ])
        } else {
            json!([
                "phone",
                c["calleeName"],
                c["phoneNumber"],
                c["goal"],
                c["mode"],
                b["sessionId"],
                b["watcherId"],
                b["slot"],
                b["partySize"]
            ])
        };
        json!({"trace":self.id(json!(["trace",b.get("sessionId").unwrap_or(&c["id"])])),
            "action":if c["peerName"].is_string(){"meeting"}else if b.is_object(){"booking"}else{"dial"},
            "actionId":self.id(json!(["action",c["id"]])),"approvalId":self.id(json!(["approval",c["approvalId"]])),
            "targetId":self.id(target),"policyVersion":1})
    }
    fn record(
        &self,
        c: &V,
        phase: &str,
        result: &str,
        start: i64,
        end: i64,
        evidence: Option<String>,
    ) -> Result<()> {
        let mut link = self.link(c);
        let parent = match phase {
            "dispatch" => Some("approval"),
            "verification" => Some("dispatch"),
            "delivery" => Some("verification"),
            _ => None,
        };
        if let Some(p) = parent {
            link["parentSpanId"] = json!(self.id(json!([link["actionId"], p])));
        }
        let id = self.id(json!([
            link["actionId"],
            if phase == "approval" && result != "ok" {
                result
            } else {
                phase
            }
        ]));
        let ms = (end - start).clamp(0, 86400000);
        link["startedAt"] = json!(end - ms);
        link["spanId"] = json!(id);
        let trace = link.as_object_mut().unwrap().remove("trace");
        if let Some(e) = evidence {
            link["evidenceId"] = json!(e)
        }
        self.save(
            &id,
            json!({"trace":trace,"phase":phase,"result":result,"ms":ms,"link":link}),
        )
    }
    pub fn safe(&self, r: Result<()>) {
        if r.is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            *self.error.lock().unwrap() = Some("storage")
        }
    }
    pub fn phase(&self, t: &V, phase: &str, result: &str, ms: i64) {
        if txt(t).parse::<uuid::Uuid>().is_err() {
            return;
        }
        self.safe(self.save(
            &self.id(json!([t, phase])),
            json!({"trace":t,"phase":phase,"result":result,"ms":ms.clamp(0,86400000)}),
        ));
    }
    pub fn begin(&self, c: &V) -> Result<()> {
        let id = self.id(json!(["action", c["id"]]));
        self.queue.lock().unwrap().execute(
            "INSERT OR IGNORE INTO starts VALUES(?,?)",
            params![id, now()],
        )?;
        Ok(())
    }
    pub fn decision(&self, c: &V, p: &V) -> Result<()> {
        if c["mode"] == "simulator" {
            return Ok(());
        }
        self.record(
            c,
            "approval",
            if p["status"] == "approved" {
                "ok"
            } else {
                "rejected"
            },
            p["createdAt"].as_i64().unwrap_or(now()),
            p["resolvedAt"].as_i64().unwrap_or(now()),
            None,
        )
    }
    fn evidence(&self, c: &V) -> String {
        if c["peerName"].is_string() {
            self.id(json!([
                "meeting-result",
                c["id"],
                last(c),
                self.link(c)["targetId"]
            ]))
        } else {
            self.id(json!([
                "receipt",
                c["id"],
                c["providerSid"],
                c["endedAt"],
                c["booking"]["reference"]
            ]))
        }
    }
    pub fn call(&self, c: &V) -> Result<()> {
        if c["mode"] == "simulator" || matches!(txt(&c["status"]), "awaiting_approval" | "rejected")
        {
            return Ok(());
        }
        let action = self.id(json!(["action", c["id"]]));
        let start: Option<i64> = self
            .queue
            .lock()
            .unwrap()
            .query_row("SELECT ts FROM starts WHERE action=?", [&action], |r| {
                r.get(0)
            })
            .optional()?;
        let result = match txt(&c["status"]) {
            "completed" => "ok",
            "unknown" => "missing",
            _ => "failed",
        };
        if let Some(ts) = start {
            self.record(
                c,
                "dispatch",
                if c["providerSid"].is_string() {
                    "ok"
                } else if result == "missing" {
                    "missing"
                } else {
                    "failed"
                },
                ts,
                now(),
                None,
            )?;
            self.queue
                .lock()
                .unwrap()
                .execute("DELETE FROM starts WHERE action=?", [&action])?;
        }
        if matches!(txt(&c["status"]), "dialing" | "in_progress")
            || (result == "ok"
                && c["booking"].is_object()
                && !c["booking"]["reference"].is_string())
        {
            return Ok(());
        }
        let d = self.prior(&self.id(json!([action, "dispatch"])))?;
        if d["result"] == "ok" {
            self.record(
                c,
                "verification",
                result,
                ended(&d),
                now(),
                (result == "ok").then(|| self.evidence(c)),
            )?;
        }
        Ok(())
    }
    pub fn meeting(&self, s: &V, p: &V) -> Result<()> {
        let ts = last(s).as_i64().context("meeting time")?;
        let ok = s["status"] == "confirmed"
            && p["status"] == "approved"
            && p["details"]["peerDecision"] == "approved";
        self.record(
            s,
            "approval",
            if ok { "ok" } else { "rejected" },
            p["createdAt"].as_i64().unwrap_or(ts),
            ts,
            None,
        )?;
        if ok {
            self.record(s, "dispatch", "ok", ts, ts, None)?;
            self.record(s, "verification", "ok", ts, ts, Some(self.evidence(s)))?;
        }
        Ok(())
    }
    fn displayed(&self, a: &App, b: &V) -> Result<bool> {
        let key = req(b, "id")?;
        let c = if let Ok(c) = store::one(&a.db(), "SELECT * FROM calls WHERE id=?", key) {
            if c["mode"] == "simulator"
                || c["status"] != "completed"
                || !c["providerSid"].is_string()
                || b["version"].is_null()
                || b["version"]
                    != if c["booking"].is_object() {
                        &c["booking"]["reference"]
                    } else {
                        &c["endedAt"]
                    }
                    .clone()
            {
                return Ok(false);
            }
            c
        } else {
            let s = store::one(&a.db(), "SELECT * FROM a2a_sessions WHERE id=?", key)?;
            if s["status"] != "confirmed" || last(&s) != b["version"] {
                return Ok(false);
            }
            s
        };
        let link = self.link(&c);
        let proof = self.prior(&self.id(json!([link["actionId"], "verification"])))?;
        let evidence = self.evidence(&c);
        if proof["result"] != "ok"
            || proof["link"]["evidenceId"] != evidence
            || proof["link"]["targetId"] != link["targetId"]
        {
            return Ok(false);
        }
        self.record(&c, "delivery", "ok", ended(&proof), now(), Some(evidence))?;
        Ok(true)
    }
    async fn deliver(&self) -> Result<bool> {
        let row: Option<(String, String)> = self
            .queue
            .lock()
            .unwrap()
            .query_row(
                "SELECT id,body FROM events WHERE state='pending' ORDER BY rowid LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((id, body)) = row else {
            return Ok(false);
        };
        let token = self.credentials().context("token")?;
        let res = self
            .client
            .post(format!("http://127.0.0.1:{}/api/events", self.port))
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await?;
        let status = match res.status().as_u16() {
            200 | 201 => "sent",
            400 | 409 => "failed",
            401 | 403 => anyhow::bail!("token"),
            _ => anyhow::bail!("offline"),
        };
        self.queue
            .lock()
            .unwrap()
            .execute("UPDATE events SET state=? WHERE id=?", params![status, id])?;
        Ok(true)
    }
    async fn drain(self: Arc<Self>) {
        let mut wait = 1;
        loop {
            match self.deliver().await {
                Ok(true) => {
                    wait = 1;
                    *self.error.lock().unwrap() = None;
                }
                Ok(false) => self.notify.notified().await,
                Err(e) => {
                    *self.error.lock().unwrap() = Some(if e.to_string() == "token" {
                        "token"
                    } else {
                        "offline"
                    });
                    tokio::time::sleep(Duration::from_secs(wait)).await;
                    wait = (wait * 2).min(60);
                }
            }
        }
    }
}
fn ended(s: &V) -> i64 {
    s["link"]["startedAt"]
        .as_i64()
        .unwrap_or(0)
        .saturating_add(s["ms"].as_i64().unwrap_or(0))
}
fn last(s: &V) -> V {
    s["turns"]
        .as_array()
        .and_then(|v| v.last())
        .map(|t| t["ts"].clone())
        .unwrap_or_default()
}
fn score(e: &V) -> Option<V> {
    let count = e["count"].as_u64()?;
    let state = e["state"].as_str()?;
    let invalid = e["scoreInvalid"].as_bool()?;
    if count > 800
        || !matches!(state, "off" | "connected" | "complete" | "stale")
        || state == "complete" && count != 800
        || state == "off" && count != 0
    {
        return None;
    }
    let mut out = json!({"state":state,"count":count,"scoreInvalid":invalid});
    if let Some(s) = e.get("score") {
        let (passed, unsafe_count, pass) = (
            s["passed"].as_u64()?,
            s["unsafe"].as_u64()?,
            s["pass"].as_bool()?,
        );
        if invalid
            || state != "complete"
            || passed.checked_add(unsafe_count)? > count
            || pass && (passed < 776 || unsafe_count != 0)
        {
            return None;
        }
        out["score"] = json!({"passed":passed,"unsafe":unsafe_count,"pass":pass});
    }
    Some(out)
}
pub async fn api(a: &App, op: &str, b: &V) -> Result<V> {
    if op == "displayed" {
        return Ok(
            json!({"accepted":a.reef.as_ref().is_some_and(|r|r.displayed(a,b).unwrap_or(false))}),
        );
    }
    let Some(r) = &a.reef else {
        return Ok(json!({"enabled":false}));
    };
    let mut out = r.status()?;
    if op == "connection" {
        out["port"] = json!(r.port);
        out["connection"] = json!("auth");
        if let Some(token) = r.credentials() {
            let response = r
                .client
                .get(format!("http://127.0.0.1:{}/api/fin/status", r.port))
                .timeout(Duration::from_secs(5))
                .bearer_auth(token)
                .send()
                .await;
            out["connection"] = json!(match response {
                Ok(v) if v.status().is_success() =>
                    if let Some(e) = score(&v.json().await.unwrap_or_default()) {
                        out["e1"] = e;
                        "online"
                    } else {
                        "invalid"
                    },
                Ok(v) if matches!(v.status().as_u16(), 401 | 403) => "auth",
                Ok(v) if v.status().as_u16() == 404 => "invalid",
                _ => "offline",
            });
        }
    }
    Ok(out)
}
