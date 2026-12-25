use crate::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use store::{one, rows};

fn secret(db: &Connection, key: &str) -> Result<String> {
    let v: Option<String> = db.query_row(
        "SELECT shared_secret FROM a2a_peers WHERE id=?",
        [key],
        |r| r.get(0),
    )?;
    v.filter(|s| !s.trim().is_empty())
        .ok_or_else(|| err(409, "친구의 공유 키가 필요합니다."))
}
pub fn fingerprint(db: &Connection, w: &V, peer: &str) -> Result<String> {
    let p = one(db, "SELECT * FROM a2a_peers WHERE id=?", peer)?;
    let data = json!([
        w["id"],
        w["createdAt"],
        w["url"],
        w["kind"],
        w["intervalSec"],
        w["targetValue"],
        w["renderMode"],
        p["id"],
        p["name"],
        p["group"],
        p["endpointUrl"],
        secret(db, peer)?
    ]);
    Ok(format!("{:x}", Sha256::digest(data.to_string().as_bytes())))
}
fn slots(v: &V) -> Vec<V> {
    v["freeSlots"]
        .as_array()
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| vec![json!("내일 19:00-21:00")])
}
fn peer_request(a: &App, key: &str, route: &str) -> Result<(V, reqwest::RequestBuilder)> {
    let db = a.db();
    let peer = one(&db, "SELECT * FROM a2a_peers WHERE id=?", key)?;
    let url = web_url(&format!(
        "{}/api/a2a/{route}",
        req(&peer, "endpointUrl")?.trim_end_matches('/')
    ))?;
    let s = secret(&db, key)?;
    let builder = a
        .http
        .post(url)
        .timeout(Duration::from_secs(10))
        .header("x-fin-a2a-secret-base64", STANDARD.encode(&s));
    Ok((peer, builder))
}
fn save(
    a: &App,
    p: &V,
    thread: &str,
    topic: &str,
    peer_session: &str,
    slot: &str,
    venue: &str,
    booking: Option<&V>,
    key: &str,
) -> Result<V> {
    let db = a.db();
    let tx = db.unchecked_transaction()?;
    let approval = id();
    let ts = now();
    let mut details = json!({"sessionId":key,"peerSessionId":peer_session,"peerName":p["name"],"slot":slot,"venue":venue,"topic":topic});
    if let Some(b) = booking {
        details["booking"] = b.clone();
    }
    let title = format!("약속 조율 승인 · {} · {topic}", txt(&p["name"]));
    let summary = format!("{slot} · {venue}");
    let turns = json!([{"from":p["name"],"kind":"proposal","message":topic,"slot":slot,"venue":venue,"ts":ts}]);
    tx.execute(
        "INSERT INTO approvals(id,thread_id,category,title,summary,details_json,status,created_at)
      VALUES(?,?,'a2a_plan',?,?,?,'pending',?)",
        params![approval, thread, title, summary, details.to_string(), ts],
    )?;
    tx.execute("INSERT INTO a2a_sessions(id,peer_id,peer_name,topic,status,proposed_slot,proposed_venue,turns_json,approval_id,created_at)
      VALUES(?,?,?,?,'awaiting_approval',?,?,?,?,?)",params![key,txt(&p["id"]),txt(&p["name"]),topic,slot,venue,turns.to_string(),approval,ts])?;
    let (s, ap) = records(&tx, key)?;
    tx.commit()?;
    a.emit(json!({"type":"approval_created","approval":ap}));
    a.emit(json!({"type":"a2a_updated","session":s}));
    a.changed();
    Ok(json!({"session":s,"approval":ap}))
}
pub fn records(db: &Connection, id: &str) -> Result<(V, V)> {
    let s = one(db, "SELECT * FROM a2a_sessions WHERE id=?", id)?;
    let p = one(
        db,
        "SELECT * FROM approvals WHERE id=? AND category='a2a_plan'",
        req(&s, "approvalId")?,
    )?;
    let d = &p["details"];
    if d["sessionId"] != id
        || d["peerName"] != s["peerName"]
        || d["slot"] != s["proposedSlot"]
        || d["venue"] != s["proposedVenue"]
        || d["topic"] != s["topic"]
    {
        return Err(err(409, "약속과 승인 기록이 일치하지 않습니다."));
    }
    Ok((s, p))
}
pub async fn propose(a: &App, b: &V, checkpoint: Option<&V>) -> Result<V> {
    let peer = req(b, "peerId")?;
    let mut topic = req(b, "topic")?.to_owned();
    let thread = b["threadId"].as_str().unwrap_or("default");
    let booking = b.get("booking");
    if let Some(plan) = booking {
        booking::validate(plan)?;
        if !booking::available(a, plan).await? {
            return Err(err(409, "매장과 잔여 좌석을 다시 확인하지 못했습니다."));
        }
        topic = format!("{} {}명 예약", txt(&plan["venue"]), plan["partySize"]);
    }
    let v = a.v()?;
    let mut offer = slots(&v);
    if let Some(slot) = b.get("slot") {
        if !slot.is_string() || !offer.contains(slot) {
            return Err(err(409, "지정한 시간이 내 가능 시간에 없습니다."));
        }
        offer = vec![slot.clone()];
    }
    let key = id();
    let (p, http) = peer_request(a, peer, "negotiate")?;
    let mut body = json!({"fromName":v["ownerName"],"sessionId":key,"topic":topic,"proposedSlots":offer,"fixedSlot":b.get("slot").is_some(),"preferredCuisines":[]});
    if let Some(plan) = booking {
        body["venue"] = plan["venue"].clone()
    }
    if let Some(check) = checkpoint {
        booking::before_send(a, check)?;
    }
    let res = http
        .json(&body)
        .send()
        .await
        .map_err(|_| err(502, "약속 제안 결과가 불분명해 재전송하지 않습니다."))?;
    if res.status() == 409 {
        return Err(err(409, "상대방이 지정한 시간에 동의하지 않았습니다."));
    }
    if !res.status().is_success() {
        return Err(err(502, "약속 제안 결과를 확인할 수 없습니다."));
    }
    let r: V = res.json().await?;
    let slot = req(&r, "matchedSlot")?;
    let venue = req(&r, "matchedVenue")?;
    if r["status"] != "agreed"
        || !offer.contains(&r["matchedSlot"])
        || booking.is_some_and(|x| x["venue"] != venue)
        || r.get("responderName").is_some_and(|n| n != &p["name"])
    {
        return Err(err(409, "약속 조건이 일치하지 않습니다."));
    }
    save(
        a,
        &p,
        thread,
        &topic,
        req(&r, "sessionId")?,
        slot,
        venue,
        booking,
        &key,
    )
}
pub fn incoming(a: &App, h: &HeaderMap, op: &str, b: &V) -> Result<V> {
    let name = req(b, "fromName")?;
    let provided = if let Some(e) = h.get("x-fin-a2a-secret-base64") {
        STANDARD.decode(e.as_bytes()).unwrap_or_default()
    } else {
        h.get("x-fin-a2a-secret")
            .map(|h| h.as_bytes().to_vec())
            .unwrap_or_default()
    };
    let peer = {
        let db = a.db();
        let mut peers = rows(&db, "SELECT * FROM a2a_peers WHERE name=?", [name])?;
        peers.retain(|p| {
            secret(&db, txt(&p["id"])).is_ok_and(|s| bool::from(s.as_bytes().ct_eq(&provided)))
        });
        if peers.len() != 1 {
            return Err(err(401, "친구 인증 실패"));
        }
        peers.remove(0)
    };
    let key = req(b, "sessionId")?;
    if op == "decision" {
        let (s, p) = records(&a.db(), key)?;
        if s["peerId"] != peer["id"] || p["details"]["peerSessionId"] != req(b, "peerSessionId")? {
            return Err(err(404, "약속 연결을 확인할 수 없습니다."));
        }
        let (_, updated) = apply(a, key, req(b, "decision")?)?;
        return Ok(json!({"decision":updated["status"]}));
    }
    let v = a.v()?;
    let mine = slots(&v);
    let offered = b["proposedSlots"]
        .as_array()
        .ok_or_else(|| err(400, "가능 시간 필요"))?;
    let slot = offered
        .iter()
        .find(|s| s.is_string() && mine.contains(s))
        .ok_or_else(|| err(409, "가능 시간이 겹치지 않습니다."))?;
    let venue = if b.get("venue").is_some() {
        req(b, "venue")?
    } else {
        "장소 협의"
    };
    let topic = req(b, "topic")?;
    if venue.chars().count() > 100 || topic.len() > 1000 || key.len() > 200 {
        return Err(err(400, "제안 형식 오류"));
    }
    let remote = txt(&peer["id"]);
    let _guard = a.busy.lock().unwrap();
    let existing = rows(
        &a.db(),
        "SELECT s.* FROM a2a_sessions s JOIN approvals p ON s.approval_id=p.id WHERE s.peer_id=? AND json_extract(p.details_json,'$.peerSessionId')=?",
        params![remote, key],
    )?;
    let sid = if let Some(s) = existing.first() {
        if s["topic"] != topic || s["proposedSlot"] != *slot || s["proposedVenue"] != venue {
            return Err(err(409, "제안 조건이 변경됐습니다."));
        }
        txt(&s["id"]).to_owned()
    } else {
        let sid = id();
        save(
            a,
            &peer,
            "default",
            topic,
            key,
            txt(slot),
            venue,
            None,
            &sid,
        )?;
        sid
    };
    Ok(
        json!({"status":"agreed","sessionId":sid,"responderName":v["ownerName"],"matchedSlot":slot,"matchedVenue":venue,"replyMessage":"가능한 시간입니다. 양쪽 승인을 기다립니다."}),
    )
}
fn apply(a: &App, key: &str, decision: &str) -> Result<(V, V)> {
    if !matches!(decision, "pending" | "approved" | "rejected") {
        return Err(err(400, "승인 결과 오류"));
    }
    let (s, p, changed) = {
        let db = a.db();
        let tx = db.unchecked_transaction()?;
        let (s, mut p) = records(&tx, key)?;
        if s["status"] != "awaiting_approval" {
            return Ok((s, p));
        }
        if decision != "pending" && p["details"]["peerDecision"].is_null() {
            p["details"]["peerDecision"] = json!(decision);
            tx.execute(
                "UPDATE approvals SET details_json=? WHERE id=?",
                params![p["details"].to_string(), txt(&p["id"])],
            )?;
        }
        let declined = p["status"] == "rejected" || p["details"]["peerDecision"] == "rejected";
        let confirmed = p["status"] == "approved" && p["details"]["peerDecision"] == "approved";
        if declined || confirmed {
            if declined {
                tx.execute("UPDATE approvals SET status='rejected',resolved_at=? WHERE id=? AND status='pending'",params![now(),txt(&p["id"])])?;
            }
            let turn = json!({"from":"Fin","kind":if declined{"reject"}else{"accept"},"message":if declined{"약속이 거절되었습니다."}else{"두 분 모두 승인했습니다."},"ts":now()});
            tx.execute("UPDATE a2a_sessions SET status=?,turns_json=json_insert(turns_json,'$[#]',json(?)) WHERE id=?",params![if declined{"declined"}else{"confirmed"},turn.to_string(),key])?;
        }
        let (s, p) = records(&tx, key)?;
        tx.commit()?;
        (s, p, declined || confirmed)
    };
    if changed && let Some(r) = &a.reef {
        r.safe(r.meeting(&s, &p));
    }
    a.emit(json!({"type":"a2a_updated","session":s}));
    if s["status"] == "confirmed"
        && p["details"]["booking"].is_object()
        && !txt(&p["details"]["booking"]["phoneNumber"]).is_empty()
    {
        let _ = booking::prepare(a, key, "");
    }
    booking::reconcile(a, key)?;
    a.changed();
    Ok((s, p))
}
pub async fn sync(a: &App, key: &str) -> Result<V> {
    let (s, p) = apply(a, key, "pending")?;
    let (_, http) = peer_request(a, req(&s, "peerId")?, "decision")?;
    let body = json!({"sessionId":req(&p["details"],"peerSessionId")?,"peerSessionId":key,"fromName":a.v()?["ownerName"],"decision":p["status"]});
    let response = http
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json::<V>()
        .await?;
    let (s, _) = apply(a, key, req(&response, "decision")?)?;
    Ok(json!({"session":s}))
}

pub fn candidate(a: &App, text: &str, thread: &str) -> Result<V> {
    let re = regex::Regex::new(
        r"^([^\s,]+?)(?:하고|이랑|랑|와|과)\s+(?:(.{1,70}?)\s*(?:때문에|목적으로)\s+)?(\d{4}.+?)(?:에|으로|로)?\s*약속\s*(?:잡아|조율해|제안해)\s*(?:줘|주세요)[.!]?$",
    )?;
    let c = re
        .captures(text.trim())
        .ok_or_else(|| err(409, "친구와 일시가 명시된 약속 요청이 필요합니다."))?;
    let slot = booking::parse_slot(c[3].trim())?;
    let db = a.db();
    let peers = rows(&db, "SELECT id FROM a2a_peers WHERE name=?", [&c[1]])?;
    if peers.len() != 1 || !slots(&store::vault(&db)?).contains(&json!(slot)) {
        return Err(err(409, "친구와 가능 시간을 확인해 주세요."));
    }
    Ok(
        json!({"peerId":peers[0]["id"],"topic":c.get(2).map_or("약속",|m|m.as_str()),"slot":slot,"threadId":thread}),
    )
}
