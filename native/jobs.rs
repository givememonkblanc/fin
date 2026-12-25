use crate::*;
use regex::Regex;
use sha2::{Digest, Sha256};
use store::{one, rows};

pub fn create_watch(a: &App, b: &V) -> Result<V> {
    let url = req(b, "url")?;
    web_url(url)?;
    let kind = b["kind"].as_str().unwrap_or("text_change");
    let target = txt(&b["targetValue"]).trim();
    let sec = b
        .get("intervalSec")
        .map_or(60, |v| v.as_i64().unwrap_or(-1));
    let mode = b["renderMode"].as_str().unwrap_or("http");
    if !(15..=86400).contains(&sec)
        || !matches!(mode, "http" | "cdp")
        || !match kind {
            "keyword_present" | "keyword_absent" => !target.is_empty(),
            "text_change" => true,
            "price_below" => target.replace(',', "").parse::<u64>().is_ok_and(|p| p > 0),
            _ => false,
        }
    {
        return Err(err(400, "주소, 조건 또는 감시 간격을 확인해 주세요."));
    }
    let db = a.db();
    let key = id();
    db.execute("INSERT INTO watchers(id,name,url,kind,render_mode,target_value,interval_sec,enabled,last_status,created_at) VALUES(?,?,?,?,?,?,?,1,'pending',?)",params![key,b["name"].as_str().unwrap_or("웹 감시"),url,kind,mode,target,sec,now()])?;
    let result = one(&db, "SELECT * FROM watchers WHERE id=?", &key)?;
    a.changed();
    Ok(result)
}
pub async fn read(a: &App, w: &V) -> Result<String> {
    let url = web_url(txt(&w["url"]))?;
    if w["renderMode"] == "cdp" {
        let mut tab = browser::Browser::default();
        return tab.read_background(a, url.as_str()).await;
    }
    let mut r = a.http.get(url).send().await?;
    if !r.status().is_success() {
        return Err(err(502, "페이지 응답 오류"));
    }
    let mut bytes = vec![];
    while let Some(chunk) = r.chunk().await? {
        if bytes.len() + chunk.len() > 4_000_000 {
            return Err(err(400, "페이지가 너무 큽니다."));
        }
        bytes.extend_from_slice(&chunk);
    }
    let s = std::str::from_utf8(&bytes)?;
    if Regex::new(r#"(?i)<input\b[^>]*type\s*=\s*['"]?password|로그인\s*(필요|후)|sign in to continue|captcha"#)?.is_match(s){return Err(err(409,"로그인이나 직접 확인이 필요합니다."))}
    let mut text = s.to_owned();
    for tag in ["script", "style", "head", "template"] {
        text = Regex::new(&format!("(?is)<{tag}\\b[^>]*>.*?</{tag}\\s*>"))?
            .replace_all(&text, " ")
            .into_owned();
    }
    let text = Regex::new("(?s)<!--.*?-->|<[^>]+>")?
        .replace_all(&text, " ")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&");
    Ok(text.split_whitespace().collect::<Vec<_>>().join(" "))
}
pub fn evaluate(w: &V, text: &str) -> Result<(bool, String)> {
    if text.trim().is_empty() {
        return Err(err(409, "페이지가 비어 있어요."));
    }
    let target = txt(&w["targetValue"]).to_lowercase();
    let matched = match txt(&w["kind"]) {
        "keyword_present" => text.to_lowercase().contains(&target),
        "keyword_absent" => !text.to_lowercase().contains(&target),
        "price_below" => {
            let limit = target.replace(',', "").parse::<u64>()?;
            Regex::new(r"(?:가격|판매가|₩)\s*[:：]?\s*([0-9,]+)|([0-9,]+)\s*원")?
                .captures_iter(text)
                .any(|c| {
                    c.get(1)
                        .or(c.get(2))
                        .and_then(|m| m.as_str().replace(',', "").parse::<u64>().ok())
                        .is_some_and(|n| n > 0 && n <= limit)
                })
        }
        "text_change" => {
            let hash = format!("{:x}", Sha256::digest(text.as_bytes()))[..16].to_string();
            return Ok((
                w["lastSnapshot"].is_string() && w["lastSnapshot"] != hash,
                hash,
            ));
        }
        _ => return Err(err(400, "지원하지 않는 감시 조건입니다.")),
    };
    Ok((matched, clip(text, 600)))
}
struct Checking(App, String);
impl Drop for Checking {
    fn drop(&mut self) {
        self.0.busy.lock().unwrap().remove(&self.1);
    }
}
pub async fn check(a: &App, key: &str) -> Result<V> {
    if !a.busy.lock().unwrap().insert(key.into()) {
        return Err(err(409, "이미 확인 중입니다."));
    }
    let _lock = Checking(a.clone(), key.into());
    let result = sample(a, key).await?;
    booking::resume(a, key).await?;
    Ok(result)
}
async fn sample(a: &App, key: &str) -> Result<V> {
    let sql = "SELECT * FROM watchers WHERE id=?";
    let w = one(&a.db(), sql, key)?;
    let result = read(a, &w).await.and_then(|text| evaluate(&w, &text));
    let db = a.db();
    let tx = db.unchecked_transaction()?;
    if one(&tx, sql, key)? != w {
        return Err(err(409, "감시 조건이 바뀌었습니다."));
    }
    let mut suggestion = V::Null;
    match result {
        Ok((matched, snapshot)) => {
            tx.execute("UPDATE watchers SET last_checked_at=?,last_status=?,last_error=NULL,last_snapshot=?,last_matched=? WHERE id=?",params![now(),if matched{"triggered"}else{"ok"},snapshot,matched,key])?;
            if matched && (w["lastMatched"] != true || w["kind"] == "text_change") {
                let sid = id();
                tx.execute("INSERT INTO suggestions(id,source,title,body,prompt,status,created_at) VALUES(?,'watcher',?,'감시 조건이 충족됐어요.',?,'active',?)",params![sid,txt(&w["name"]),txt(&w["url"]),now()])?;
                suggestion = one(&tx, "SELECT * FROM suggestions WHERE id=?", &sid)?;
            }
        }
        Err(e) => {
            tx.execute(
                "UPDATE watchers SET last_checked_at=?,last_status='error',last_error=? WHERE id=?",
                params![now(), explain(&e), key],
            )?;
        }
    }
    let watch = one(&tx, sql, key)?;
    tx.commit()?;
    a.changed();
    Ok(json!({"watcher":watch,"suggestion":suggestion}))
}
pub fn report(a: &App, key: &str) -> Result<String> {
    let w = one(&a.db(), "SELECT * FROM watchers WHERE id=?", key)?;
    let state = match txt(&w["lastStatus"]) {
        "ok" => "아직 조건이 충족되지 않았어요.",
        "triggered" => "조건이 충족됐어요.",
        "error" => "확인에 실패해 조건 충족 여부를 알 수 없어요.",
        _ => "첫 확인을 기다리고 있어요.",
    };
    Ok(format!(
        "{} · {}초 간격 · {} {}",
        txt(&w["name"]),
        w["intervalSec"],
        txt(&w["targetValue"]),
        state
    ))
}
pub fn tasks(db: &Connection) -> Result<Vec<V>> {
    Ok(
        rows(db, "SELECT payload FROM assignments ORDER BY due_at", [])?
            .into_iter()
            .map(|mut v| v["payload"].take())
            .collect(),
    )
}
fn next(t: &V) -> i64 {
    let period = if t["repeat"] == "daily" {
        86400000
    } else {
        604800000
    };
    let due = t["dueAt"].as_i64().unwrap_or(now());
    due + ((now() - due).max(0) / period + 1) * period
}
fn change(db: &Connection, t: &mut V, state: &str, reason: &str, due: Option<i64>) -> Result<()> {
    let rev = t["revision"].as_i64().context("revision")?;
    t["state"] = json!(state);
    t["updatedAt"] = json!(now());
    t["revision"] = json!(rev + 1);
    if reason.is_empty() {
        t.as_object_mut().unwrap().remove("reason");
    } else {
        t["reason"] = json!(reason);
    }
    if state == "running" {
        t["runs"] = json!(t["runs"].as_i64().unwrap_or(0) + 1);
    }
    if let Some(due) = due {
        t["dueAt"] = json!(due);
    }
    if db.execute("UPDATE assignments SET state=?,due_at=?,revision=?,payload=? WHERE thread_id=? AND revision=?",params![state,t["dueAt"].as_i64(),rev+1,t.to_string(),txt(&t["threadId"]),rev])?!=1{return Err(err(409,"작업 상태가 바뀌었어요."))}
    Ok(())
}
pub fn pause_on_message(db: &Connection, t: &str) -> Result<()> {
    if t.starts_with("work_")
        && let Ok(row) = one(db, "SELECT payload FROM assignments WHERE thread_id=?", t)
    {
        let mut task = row["payload"].clone();
        if task["state"] == "scheduled" {
            change(db, &mut task, "paused", "", None)?;
        }
    }
    Ok(())
}
pub fn assign(a: &App, key: Option<&str>, b: &V) -> Result<V> {
    let db = a.db();
    let task = if let Some(key) = key {
        let mut t = one(
            &db,
            "SELECT payload FROM assignments WHERE thread_id=?",
            key,
        )?["payload"]
            .clone();
        if b["revision"] != t["revision"] {
            return Err(err(409, "작업 상태가 바뀌었어요."));
        }
        let (state, due) = match (txt(&b["action"]), txt(&t["state"])) {
            ("pause", "scheduled") => ("paused", None),
            ("resume", "paused") if t["dueAt"].as_i64() > Some(now()) => ("scheduled", None),
            ("now", "paused") => ("scheduled", Some(now())),
            ("now", "review") if t["reason"] == "overdue" => ("scheduled", Some(now())),
            ("next", "review") if t["repeat"] != "once" => ("scheduled", Some(next(&t))),
            ("finish", "review" | "paused" | "scheduled") => ("done", None),
            _ => return Err(err(409, "현재 작업을 변경할 수 없어요.")),
        };
        if db.query_row(
            "SELECT count(*) FROM approvals WHERE thread_id=? AND status='pending'",
            [key],
            |r| r.get::<_, i64>(0),
        )? > 0
        {
            return Err(err(409, "대기 중인 승인이 있습니다."));
        }
        change(&db, &mut t, state, "", due)?;
        t
    } else {
        let goal = store::redact(&store::vault(&db)?, req(b, "goal")?);
        let uuid = uuid::Uuid::parse_str(req(b, "requestId")?)
            .map_err(|_| err(400, "작업 ID가 올바르지 않습니다."))?;
        let tid = format!("work_{uuid}");
        if let Ok(row) = one(
            &db,
            "SELECT payload FROM assignments WHERE thread_id=?",
            &tid,
        ) {
            let t = &row["payload"];
            if t["goal"] == goal && t["repeat"] == b["repeat"] && t["firstDueAt"] == b["dueAt"] {
                return Ok(json!({"task":t}));
            }
            return Err(err(409, "이미 등록한 작업입니다."));
        }
        let ts = now();
        let due = if b["dueAt"].is_null() {
            ts
        } else {
            b["dueAt"].as_i64().unwrap_or(-1)
        };
        if goal.chars().count() > 4000
            || !matches!(txt(&b["repeat"]), "once" | "weekly" | "daily")
            || due < ts
            || due > ts + 366 * 86400000
        {
            return Err(err(400, "목표와 실행 시각을 확인해 주세요."));
        }
        let task = json!({"threadId":tid,"goal":goal,"state":"scheduled","dueAt":due,"firstDueAt":b["dueAt"],"repeat":b["repeat"],"createdAt":ts,"updatedAt":ts,"revision":1,"runs":0});
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO threads VALUES(?,?,'idle',?,?)",
            params![tid, clip(&goal, 44), ts, ts],
        )?;
        tx.execute(
            "INSERT INTO assignments VALUES(?,'scheduled',?,1,?)",
            params![tid, due, task.to_string()],
        )?;
        tx.commit()?;
        task
    };
    a.changed();
    Ok(json!({"task":task}))
}
fn tick(a: &App) -> Result<()> {
    let db = a.db();
    let due = rows(
        &db,
        "SELECT id FROM watchers WHERE enabled=1 AND (last_checked_at IS NULL OR last_checked_at+1000*interval_sec<=?) ORDER BY last_checked_at LIMIT 4",
        [now()],
    )?;
    for w in due {
        let a = a.clone();
        tokio::spawn(async move {
            let _ = check(&a, txt(&w["id"])).await;
        });
    }
    let list = tasks(&db)?;
    let mut running = list.iter().filter(|t| t["state"] == "running").count();
    for mut t in list {
        if running >= 2 {
            break;
        }
        let due = t["dueAt"].as_i64().unwrap_or(0);
        if t["state"] != "scheduled" || due > now() {
            continue;
        }
        let tid = txt(&t["threadId"]).to_string();
        if now() - due > 900_000 {
            change(&db, &mut t, "review", "overdue", None)?;
            a.changed();
            continue;
        }
        if db.query_row(
            "SELECT count(*) FROM approvals WHERE status='pending' AND thread_id=?",
            [&tid],
            |r| r.get::<_, i64>(0),
        )? > 0
        {
            change(&db, &mut t, "review", "approval", None)?;
            a.changed();
            continue;
        }
        change(&db, &mut t, "running", "", None)?;
        running += 1;
        let a = a.clone();
        a.changed();
        tokio::spawn(async move {
            let result = agent::chat(a.clone(), tid.clone(), json!({"text":t["goal"]}), true).await;
            let ok = result.is_ok_and(|m| {
                m["approvalId"].is_null()
                    && m["steps"]
                        .as_array()
                        .is_some_and(|s| s.iter().all(|st| st["status"] == "done"))
            });
            let later = (ok && t["repeat"] != "once").then(|| next(&t));
            let _ = change(
                &a.db(),
                &mut t,
                if later.is_some() {
                    "scheduled"
                } else {
                    "review"
                },
                if ok { "reply" } else { "error" },
                later,
            );
            a.emit(json!({"type":"state_changed","assignmentReady":tid}));
        });
    }
    Ok(())
}
pub fn start(a: App) -> Result<()> {
    {
        let db = a.db();
        for mut task in tasks(&db)? {
            if task["state"] == "running" {
                change(&db, &mut task, "review", "interrupted", None)?;
            }
        }
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if tick(&a).is_err() {
                eprintln!("Fin scheduler could not update a task");
            }
        }
    });
    Ok(())
}
