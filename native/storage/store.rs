use crate::*;
use rusqlite::{Connection, params, types::ValueRef};
use std::fs;
use std::io::Write;

pub const DOCS: [&str; 3] = ["SOUL.md", "MEMORY.md", "HEARTBEAT.md"];
const SECRETS: [&str; 5] = [
    "katApiKey",
    "twilioAuthToken",
    "telegramBotToken",
    "mantaHubToken",
    "calendarIcsUrl",
];
const KAT: [(&str, &str); 5] = [
    ("katApiKey", "KATCLOUD_API_KEY"),
    ("katGroupId", "KATCLOUD_GROUP_ID"),
    ("katAgentId", "KATCLOUD_AGENT_ID"),
    ("katChannelId", "KATCLOUD_CALLER_CHANNEL_ID"),
    ("katGoalField", "KATCLOUD_GOAL_FIELD"),
];

pub fn directory(p: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(p)?;
    Ok(())
}
pub fn create(p: &Path, text: &str) -> Result<()> {
    let mut b = fs::OpenOptions::new();
    b.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        b.mode(0o600);
    }
    let mut file = b.open(p)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    Ok(())
}
fn default_doc(doc: &str) -> String {
    match doc {
        "HEARTBEAT.md" => "# Fin Proactive Heartbeat Checklist\n\n주기적으로 깨어나 아래 항목을 점검하고, 사용자에게 실제로 도움이 되는 변화가 있을 때만 조용히 사전 제안을 생성한다:\n\n- [ ] 등록된 웹 감시자(Watchers) 중 새 감지 항목 확인\n- [ ] 미처리 승인 요청(Approvals) 리마인드 여부 점검\n- [ ] 오늘의 일정·루틴 기반 선제 제안 확인\n".into(),
        _ => format!("# {}\n", doc.trim_end_matches(".md")),
    }
}
pub fn open(dir: &Path) -> Result<Connection> {
    directory(&dir.join("memory/daily"))?;
    for doc in DOCS {
        let p = dir.join("memory").join(doc);
        if !p.exists() {
            create(&p, &default_doc(doc))?;
        }
    }
    let p = dir.join("fin.db");
    if !p.exists() {
        create(&p, "")?;
    }
    let db = Connection::open(p)?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;")?;
    db.execute_batch(include_str!("schema.sql"))?;
    for (table, col, kind) in [
        ("watchers", "render_mode", "TEXT NOT NULL DEFAULT 'http'"),
        ("watchers", "last_matched", "INTEGER"),
        ("messages", "booking_json", "TEXT"),
        ("calls", "provider_sid", "TEXT"),
        ("calls", "booking_json", "TEXT"),
        ("calls", "inquiry_json", "TEXT"),
        ("a2a_peers", "peer_group", "TEXT"),
    ] {
        if !db.column_exists(None, table, col)? {
            db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {kind}"))?;
        }
    }
    db.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS booking_session ON calls(json_extract(booking_json,'$.sessionId'));
 CREATE INDEX IF NOT EXISTS message_watch ON messages(json_extract(booking_json,'$.watcherId'));
 CREATE INDEX IF NOT EXISTS message_booking ON messages(json_extract(booking_json,'$.sessionId'));
 INSERT OR IGNORE INTO threads VALUES ('default','핀과 시작하기','idle',0,0);
 COMMIT;")?;
    {
        let stale: Vec<(String, String)> = {
            let mut q = db.prepare("SELECT COALESCE(thread_id,''),title FROM approvals WHERE status='pending' AND category!='a2a_plan' AND id GLOB 'native_*'")?;
            q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?
        };
        for (thread, title) in &stale {
            audit(
                &db,
                thread,
                title,
                "expired",
                "서버가 재시작되어 승인 요청을 종료 · 실행하지 않음",
            )?;
        }
    }
    db.execute("UPDATE approvals SET status='expired',resolved_at=?1,resolution_note='서버가 재시작되어 승인 요청을 종료했습니다.' WHERE status='pending' AND category!='a2a_plan' AND id GLOB 'native_*'",[now()])?;
    db.execute("UPDATE calls SET status='rejected',ended_at=? WHERE status='awaiting_approval' AND id GLOB 'native_*' AND approval_id IN (SELECT id FROM approvals WHERE status IN ('rejected','expired'))",[now()])?;
    db.execute("UPDATE calls SET status='unknown' WHERE id GLOB 'native_*' AND status IN ('dialing','in_progress')",[])?;
    db.execute(r#"UPDATE messages SET content='서버가 재시작되어 실행 결과를 확인할 수 없어요.',steps_json='[{"id":"interrupted","tool":"manta_core","label":"실행 중단","status":"error"}]' WHERE id GLOB 'native_*' AND role='assistant' AND steps_json IS NULL AND thread_id IN (SELECT id FROM threads WHERE status IN ('running','waiting_approval'))"#,[])?;
    db.execute("UPDATE threads SET status='idle' WHERE status IN ('running','waiting_approval') AND id IN (SELECT thread_id FROM messages WHERE id GLOB 'native_*')",[])?;
    Ok(db)
}
fn camel(s: &str) -> String {
    let mut it = s.split('_');
    let mut out = it.next().unwrap_or_default().to_string();
    for x in it {
        let mut ch = x.chars();
        if let Some(c) = ch.next() {
            out.push(c.to_ascii_uppercase());
            out.push_str(ch.as_str());
        }
    }
    out
}
pub fn rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<V>> {
    let mut stmt = db.prepare_cached(sql)?;
    let keys: Vec<_> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rs = stmt.query(args)?;
    let mut list = vec![];
    while let Some(row) = rs.next()? {
        let mut obj = json!({});
        for (i, k) in keys.iter().enumerate() {
            let mut key = camel(k.trim_end_matches("_json"));
            let mut val = match row.get_ref(i)? {
                ValueRef::Null => continue,
                ValueRef::Integer(n)
                    if matches!(
                        k.as_str(),
                        "enabled" | "last_matched" | "tainted" | "has_shared_secret"
                    ) =>
                {
                    json!(n != 0)
                }
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(t) if k.ends_with("_json") || k == "payload" => {
                    serde_json::from_slice(t)?
                }
                ValueRef::Text(t) => json!(std::str::from_utf8(t)?),
                ValueRef::Blob(_) => continue,
            };
            match k.as_str() {
                "shared_secret" => continue,
                "peer_group" => key = "group".into(),
                "screenshot" => key = "screenshotDataUrl".into(),
                "booking_json" if keys.iter().any(|s| s == "role") => {
                    key = "bookingProgress".into();
                    if let Some(o) = val.as_object_mut() {
                        o.remove("resume");
                    }
                }
                _ => {}
            }
            obj[key] = val;
        }
        list.push(obj);
    }
    Ok(list)
}
pub fn one(db: &Connection, sql: &str, id: &str) -> Result<V> {
    rows(db, sql, [id])?
        .into_iter()
        .next()
        .ok_or_else(|| err(404, "기록을 찾을 수 없습니다."))
}
pub fn history(db: &Connection, t: &str, n: usize) -> Result<Vec<V>> {
    let mut v = rows(
        db,
        "SELECT * FROM messages WHERE thread_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?",
        params![t, n],
    )?;
    v.reverse();
    Ok(v)
}
pub fn thread(db: &Connection, id: &str, title: &str) -> Result<V> {
    db.execute(
        "INSERT OR IGNORE INTO threads VALUES(?,?,'idle',?,?)",
        params![id, title, now(), now()],
    )?;
    one(db, "SELECT * FROM threads WHERE id=?", id)
}
pub fn message(db: &Connection, m: &V) -> Result<()> {
    db.execute("INSERT INTO messages(id,thread_id,role,content,steps_json,approval_id,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,steps_json=excluded.steps_json,approval_id=excluded.approval_id",
 params![req(m,"id")?,req(m,"threadId")?,req(m,"role")?,txt(&m["content"]),m.get("steps").map(V::to_string),m["approvalId"].as_str(),m["createdAt"].as_i64()])?;
    Ok(())
}
pub fn audit(db: &Connection, t: &str, name: &str, decision: &str, reason: &str) -> Result<()> {
    db.execute(
        "INSERT INTO audit_log VALUES(?,?,?,'sensitive',0,?,?,?)",
        params![id(), t, name, decision, reason, now()],
    )?;
    Ok(())
}
pub fn docs(dir: &Path) -> Result<V> {
    let mut d = json!({});
    for k in DOCS {
        let p = dir.join("memory").join(k);
        if p.is_symlink() {
            return Err(err(409, "메모리 링크를 읽을 수 없습니다."));
        }
        d[k] = json!(fs::read_to_string(p)?);
    }
    Ok(d)
}
pub fn memory(dir: &Path, doc: &str, b: &V) -> Result<V> {
    if !DOCS.contains(&doc) {
        return Err(err(400, "지원하지 않는 문서입니다."));
    }
    let value = b["content"]
        .as_str()
        .ok_or_else(|| err(400, "문서 내용이 필요합니다."))?;
    let old = docs(dir)?;
    if let Some(expected) = b.get("expectedContent") {
        if expected != &old[doc] && value != old[doc] {
            return Err(err(409, "다른 창에서 저장한 내용이 있습니다."));
        }
    }
    let tmp = dir.join("memory").join(id());
    create(&tmp, value)?;
    fs::rename(tmp, dir.join("memory").join(doc))?;
    Ok(json!({"ok":true,"doc":doc}))
}
pub fn search(dir: &Path, q: &str) -> Result<V> {
    let mut hits = vec![];
    let q = q.trim().to_lowercase();
    if !q.is_empty() {
        for (file, content) in docs(dir)?.as_object().unwrap() {
            for (i, line) in txt(content).lines().enumerate() {
                if line.to_lowercase().contains(&q) {
                    hits.push(json!({"file":file,"line":i+1,"snippet":clip(line,320)}));
                    if hits.len() == 100 {
                        return Ok(json!(hits));
                    }
                }
            }
        }
    }
    Ok(json!(hits))
}
fn defaults() -> V {
    json!({"ownerName":"Fin","location":"Seoul","preferredCuisines":[],"freeSlots":[],"notes":"","mantaBackend":"auto","mantaHubUrl":"http://127.0.0.1:7700","mantaHubToken":"","telegramBotToken":"","telegramAllowedChatId":"","calendarIcsUrl":"","phoneProvider":"auto","katApiKey":"","katGroupId":"","katAgentId":"","katChannelId":"","katGoalField":"goal","twilioAccountSid":"","twilioAuthToken":"","twilioFromNumber":"","publicBaseUrl":""})
}
pub fn stored(db: &Connection) -> Result<V> {
    use rusqlite::OptionalExtension;
    let mut v = defaults();
    let raw: Option<String> = db
        .query_row("SELECT value FROM kv WHERE key='vault'", [], |r| r.get(0))
        .optional()?;
    if let Some(raw) = raw {
        let old: V = serde_json::from_str(&raw)?;
        for (k, x) in v.as_object_mut().unwrap() {
            if let Some(y) = old.get(k) {
                *x = y.clone();
            }
        }
    }
    Ok(v)
}
pub fn vault(db: &Connection) -> Result<V> {
    let mut v = stored(db)?;
    let mut locked = vec![];
    for (k, var) in KAT {
        if let Some(s) = env(var) {
            v[k] = json!(s);
            locked.push(k);
        }
    }
    v["katEnv"] = json!(locked);
    Ok(v)
}
pub fn public(mut v: V) -> V {
    let mut flags = json!({});
    for k in SECRETS {
        flags[k] = json!(!txt(&v[k]).is_empty());
        v.as_object_mut().unwrap().remove(k);
    }
    v["configured"] = flags;
    v
}
pub fn redact(v: &V, s: &str) -> String {
    let mut out = s.to_owned();
    for k in SECRETS {
        let key = txt(&v[k]);
        if !key.is_empty() {
            out = out.replace(key, "[비공개]");
        }
    }
    out
}
pub fn save(db: &Connection, b: &V) -> Result<V> {
    let mut v = stored(db)?;
    let current = vault(db)?;
    if b.get("mantaHubUrl").is_some()
        && b["mantaHubUrl"] != v["mantaHubUrl"]
        && !txt(&v["mantaHubToken"]).is_empty()
        && b.get("mantaHubToken").is_none()
    {
        return Err(err(400, "허브 주소를 바꾸려면 토큰을 다시 지정해 주세요."));
    }
    for (k, x) in b
        .as_object()
        .ok_or_else(|| err(400, "잘못된 설정입니다."))?
    {
        if current["katEnv"].as_array().unwrap().contains(&json!(k))
            || !(v[k].is_string() && x.is_string()
                || v[k].is_array() && x.as_array().is_some_and(|a| a.iter().all(V::is_string)))
        {
            return Err(err(400, "잘못되었거나 잠긴 설정입니다."));
        }
        v[k] = if SECRETS.contains(&k.as_str()) {
            json!(txt(x).trim())
        } else {
            x.clone()
        };
    }
    if !matches!(txt(&v["mantaBackend"]), "auto" | "native" | "agy" | "codex")
        || !matches!(txt(&v["phoneProvider"]), "auto" | "simulator" | "katcloud")
    {
        return Err(err(400, "지원하지 않는 엔진 설정입니다."));
    }
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT OR REPLACE INTO kv VALUES('vault',?)",
        [v.to_string()],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO kv VALUES('sender_revision',?)",
        [id()],
    )?;
    tx.execute(
        "UPDATE device_dispatch SET state='invalid' WHERE state='pending'",
        [],
    )?;
    tx.commit()?;
    Ok(public(vault(db)?))
}
