use crate::*;
use store::{one, rows};

pub fn briefing(db: &Connection, v: &V) -> Result<V> {
    let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0));
    Ok(
        json!({"dateLabel":chrono::Local::now().format("%Y-%m-%d").to_string(),"location":v["location"],
 "pendingApprovals":count("SELECT count(*) FROM approvals WHERE status='pending'")?,
 "activeWatchers":count("SELECT count(*) FROM watchers WHERE enabled=1")?,
 "triggeredWatchers":count("SELECT count(*) FROM watchers WHERE last_status='triggered'")?,
 "routines":[],"upcomingEvents":calendar::upcoming(v),"generatedAt":now()}),
    )
}
fn bootstrap(a: &App, q: &Q) -> Result<V> {
    let manta = agent::status(a);
    let db = a.db();
    let v = store::vault(&db)?;
    calendar::refresh(a, &v);
    let threads = rows(&db, "SELECT * FROM threads ORDER BY updated_at DESC", [])?;
    let mut messages = json!({});
    let active = q
        .get("threadId")
        .and_then(|key| threads.iter().find(|t| t["id"] == *key))
        .or(threads.first());
    for t in &threads {
        let id = txt(&t["id"]);
        if !q.contains_key("threadId") || Some(t) == active {
            messages[id] = json!(store::history(&db, id, 200)?);
        }
    }
    let brief = briefing(&db, &v)?;
    Ok(json!({
    "runtime":"rust","trackingEnabled":a.reef.is_some(),"teamAvailable":a.advisor.is_some()&&manta["available"]==true,"ownerName":v["ownerName"],
    "threads":threads,"messages":messages,"assignments":jobs::tasks(&db)?,
    "approvals":rows(&db,"SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200",[])?,
    "suggestions":rows(&db,"SELECT * FROM suggestions ORDER BY created_at DESC LIMIT 100",[])?,
    "watchers":rows(&db,"SELECT * FROM watchers ORDER BY created_at DESC",[])?,
    "calls":rows(&db,"SELECT * FROM calls ORDER BY created_at DESC LIMIT 100",[])?,
    "peers":rows(&db,"SELECT id,name,endpoint_url,peer_group,created_at,length(coalesce(shared_secret,''))>0 AS has_shared_secret FROM a2a_peers ORDER BY created_at DESC",[])?,
    "a2aSessions":rows(&db,"SELECT * FROM a2a_sessions ORDER BY created_at DESC LIMIT 100",[])?,
    "auditLog":rows(&db,"SELECT * FROM audit_log ORDER BY ts DESC LIMIT 50",[])?,
    "briefing":brief,"browser":a.frame.lock().unwrap().clone(),"devices":a.devices.lock().unwrap().clone(),
    "manta":manta,"memoryDocs":store::docs(&a.dir)?,"vault":store::public(v.clone()),
    "heartbeat":heartbeat::status(),"telegram":a.telegram.status.lock().unwrap().clone(),
    "a2aSelfCard":{"name":v["ownerName"],"endpointUrl":if txt(&v["publicBaseUrl"]).is_empty(){&a.base}else{txt(&v["publicBaseUrl"])},"protocol":"fin-a2a/v1"}
    }))
}
pub async fn run(a: App, method: &str, path: &str, q: &Q, b: V) -> Result<V> {
    let parts: Vec<_> = path.split('/').collect();
    let out = match (method, parts.as_slice()) {
        ("GET", ["bootstrap"]) => return bootstrap(&a, q),
        ("GET", ["domains"]) => return Ok(places::active_domain_config_json()),
        ("GET", ["audit"]) => {
            return Ok(
                json!({"auditLog":rows(&a.db(),"SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100",[])?}),
            );
        }
        ("GET", ["memory"]) => {
            let today = a
                .dir
                .join("memory/daily")
                .join(chrono::Local::now().format("%Y-%m-%d.md").to_string());
            return Ok(
                json!({"docs":store::docs(&a.dir)?,"todayLog":std::fs::read_to_string(today).unwrap_or_default()}),
            );
        }
        ("GET", ["memory", "search"]) => {
            return Ok(json!({"hits":store::search(&a.dir,q.get("q").map_or("",String::as_str))?}));
        }
        ("PUT", ["memory", doc]) => {
            let _guard = a.db();
            store::memory(&a.dir, doc, &b)?
        }
        ("PUT", ["vault"]) => {
            let v = store::save(&a.db(), &b)?;
            telegram::reload(&a)?;
            json!({"vault":v})
        }
        ("POST", ["threads"]) => {
            json!({"thread":store::thread(&a.db(),&id(),&clip(b["title"].as_str().unwrap_or("새 대화"),80))?})
        }
        ("POST", ["threads", t, "send"]) => {
            return Ok(json!({"message":agent::chat(a,(*t).into(),b,false).await?}));
        }
        ("POST", ["approvals", key, "resolve"]) => {
            let yes = match req(&b, "decision")? {
                "approved" => true,
                "rejected" => false,
                _ => return Err(err(400, "승인 또는 거부를 선택하세요.")),
            };
            return services::resolve(&a, key, yes).await;
        }
        ("POST", ["watchers"]) => json!({"watcher":jobs::create_watch(&a,&b)?}),
        ("POST", ["watchers", key, "check"]) => return jobs::check(&a, key).await,
        ("DELETE", ["watchers", key]) => {
            booking::stop_watch(&a, key)?;
            a.db().execute("DELETE FROM watchers WHERE id=?", [key])?;
            json!({"ok":true})
        }
        ("POST", ["assignments"]) => jobs::assign(&a, None, &b)?,
        ("POST", ["assignments", key]) => jobs::assign(&a, Some(key), &b)?,
        ("GET", ["browser", "frame"]) => return browser::run(&a, "frame", &b, false).await,
        ("POST", ["browser", op]) => {
            if !matches!(*op, "frame" | "screenshot") {
                store::audit(
                    &a.db(),
                    "user",
                    "브라우저 조작",
                    "user_action",
                    &format!("{op} · 사용자 직접 조작"),
                )?;
            }
            return browser::run(&a, op, &b, false).await;
        }
        ("GET", ["devices"]) => return Ok(json!({"devices":services::devices(&a).await?})),
        ("GET", ["devices", key, "screen"]) => return services::screen(&a, key).await,
        ("POST", ["devices", key, "command"]) => return services::command(&a, key, &b).await,
        ("POST", ["calls"]) => services::create_call(&a, &b, None)?,
        ("PUT", ["calls", key, "receipt"]) => booking::receipt(&a, key, &b)?,
        ("POST", ["a2a", "sessions"]) => {
            store::audit(
                &a.db(),
                "user",
                "일정 제안 생성",
                "user_action",
                "친구에게 일정 제안 · 사용자 직접 조작",
            )?;
            meeting::propose(&a, &b, None).await?
        }
        ("POST", ["a2a", "sessions", key, "sync"]) => meeting::sync(&a, key).await?,
        ("POST", ["a2a", "sessions", key, "call"]) => {
            booking::prepare(&a, key, txt(&b["phoneNumber"]).trim())?
        }
        ("POST", ["calls", key, "hangup"]) => services::hangup(&a, key).await?,
        ("POST", ["a2a", "peers"]) => services::peer(&a, None, &b)?,
        ("PUT" | "PATCH", ["a2a", "peers", key]) => services::peer(&a, Some(key), &b)?,
        ("DELETE", ["a2a", "peers", key]) => {
            a.db().execute("DELETE FROM a2a_peers WHERE id=?", [key])?;
            json!({"ok":true})
        }
        ("POST", ["briefing", "refresh"]) => {
            let v = a.v()?;
            calendar::prime(&v).await;
            json!({"briefing":briefing(&a.db(),&v)?})
        }
        ("POST", ["suggestions", key, "status"]) => {
            if b["status"] != "dismissed" {
                return Err(err(400, "잘못된 상태입니다."));
            }
            a.db().execute(
                "UPDATE suggestions SET status='dismissed' WHERE id=? AND status='active'",
                [key],
            )?;
            json!({"ok":true})
        }
        ("POST", ["suggestions", key, "accept"]) => {
            let s = one(
                &a.db(),
                "SELECT * FROM suggestions WHERE id=? AND status='active'",
                key,
            )?;
            if a.db().execute(
                "UPDATE suggestions SET status='processing' WHERE id=? AND status='active'",
                [key],
            )? != 1
            {
                return Err(err(409, "이미 처리 중입니다."));
            }
            let result = if txt(&s["source"]) == "watcher" {
                browser::run(&a, "open", &json!({"url":s["prompt"]}), false).await
            } else {
                let prompt = txt(&s["prompt"]).trim();
                if prompt.is_empty() {
                    Ok(json!({"ok":true}))
                } else {
                    agent::chat(a.clone(), "default".into(), json!({"text":prompt}), true).await
                }
            };
            a.db().execute(
                "UPDATE suggestions SET status=? WHERE id=?",
                params![
                    if result.is_ok() {
                        "accepted"
                    } else {
                        "unknown"
                    },
                    key
                ],
            )?;
            a.changed();
            result?;
            json!({"ok":true})
        }
        ("GET", ["reef", op @ ("connection" | "status")])
        | ("POST", ["reef", op @ "displayed"]) => return reef::api(&a, op, &b).await,
        ("GET", ["setup"]) => return Ok(setup::check(q.get("refresh").is_some()).await),
        ("GET", ["harness"]) => return Ok(services::harness(None)),
        ("POST", ["harness", "preview"]) => {
            return Ok(services::harness(Some(req(&b, "request")?)));
        }
        ("POST", ["heartbeat", "run"]) => {
            let mut out = heartbeat::run_once(&a).await?;
            out["heartbeat"] = heartbeat::status();
            return Ok(out);
        }
        _ => return Err(err(501, "이 기능은 Rust 서버에서 아직 지원하지 않습니다.")),
    };
    a.changed();
    Ok(out)
}
