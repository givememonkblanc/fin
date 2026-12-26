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
fn norm(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn strings(v: &V) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|x| !x.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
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
    reply: Option<V>,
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
    let mut turns = json!([{"from":p["name"],"kind":"proposal","message":topic,"slot":slot,"venue":venue,"ts":ts}]);
    if let Some(mut r) = reply {
        r["ts"] = json!(ts + 1);
        turns.as_array_mut().unwrap().push(r);
    }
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
    let mut offer = calendar::merge_slots(&v, slots(&v)).await;
    if let Some(slot) = b.get("slot") {
        if !slot.is_string() || !offer.contains(slot) {
            return Err(err(409, "지정한 시간이 내 가능 시간에 없습니다."));
        }
        offer = vec![slot.clone()];
    }
    let key = id();
    let (p, http) = peer_request(a, peer, "negotiate")?;
    let mut body = json!({"fromName":v["ownerName"],"sessionId":key,"topic":topic,"proposedSlots":offer,"fixedSlot":b.get("slot").is_some(),"preferredCuisines":[]});
    if b.get("slot").is_none() {
        body["preferredCuisines"] = json!(strings(&v["preferredCuisines"]));
        body["location"] = v["location"].clone();
    }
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
    // An open proposal (no fixed slot, no booking) may be answered with one counter-proposal.
    // Both owners still approve the final slot before anything is confirmed.
    let counter = r["status"] == "counter"
        && b.get("slot").is_none()
        && booking.is_none()
        && slot.chars().count() <= 200
        && venue.chars().count() <= 100;
    if !(counter || r["status"] == "agreed" && offer.contains(&r["matchedSlot"]))
        || booking.is_some_and(|x| x["venue"] != venue)
        || r.get("responderName").is_some_and(|n| n != &p["name"])
    {
        return Err(err(409, "약속 조건이 일치하지 않습니다."));
    }
    let kind = if counter { "counter" } else { "accept" };
    let message: String = r["replyMessage"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(300)
        .collect();
    let reply = json!({"from":format!("{}의 Fin", txt(&p["name"])),"kind":kind,"message":message,"slot":slot,"venue":venue});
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
        Some(reply),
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
    let fixed = b["fixedSlot"].as_bool().unwrap_or(false);
    let overlap = offered.iter().find(|s| {
        s.as_str().is_some_and(|s| {
            mine.iter()
                .any(|m| m.as_str().is_some_and(|m| norm(m) == norm(s)))
        })
    });
    if (fixed || b.get("venue").is_some()) && overlap.is_none() || fixed && offered.len() != 1 {
        return Err(err(409, "가능 시간이 겹치지 않습니다."));
    }
    let agreed = overlap.is_some();
    // No overlap in an open proposal: answer with our first free slot as a counter-proposal.
    let slot = overlap.unwrap_or(&mine[0]);
    let venue = if b.get("venue").is_some() {
        req(b, "venue")?.to_owned()
    } else if agreed {
        "장소 협의".to_owned()
    } else {
        let mine_c = {
            let c = strings(&v["preferredCuisines"]);
            if c.is_empty() {
                vec!["일식".to_owned(), "한식".to_owned()]
            } else {
                c
            }
        };
        let theirs = strings(&b["preferredCuisines"]);
        let cuisine = theirs
            .iter()
            .find(|c| mine_c.iter().any(|m| norm(m) == norm(c)))
            .unwrap_or(&mine_c[0]);
        let area = [b["location"].as_str(), v["location"].as_str()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|s| !s.is_empty())
            .unwrap_or("강남역");
        format!("{area} 추천 {cuisine} 식당")
    };
    let venue = venue.as_str();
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
    let owner = txt(&v["ownerName"]);
    let message = if agreed {
        "가능한 시간입니다. 양쪽 승인을 기다립니다.".to_owned()
    } else {
        format!(
            "{owner}님의 핀입니다! 제안하신 시간은 어려워 \"{}\" + \"{venue}\"로 역제안드립니다.",
            txt(slot)
        )
    };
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
            Some(
                json!({"from":format!("{owner}의 Fin"),"kind":if agreed{"accept"}else{"counter"},"message":message,"slot":slot,"venue":venue}),
            ),
        )?;
        sid
    };
    Ok(
        json!({"status":if agreed{"agreed"}else{"counter"},"sessionId":sid,"responderName":v["ownerName"],"matchedSlot":slot,"matchedVenue":venue,"replyMessage":message}),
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
    let body = json!({"sessionId":req(&p["details"],"peerSessionId")?,"peerSessionId":key,"fromName":a.v()?["ownerName"],"decision":if matches!(txt(&p["status"]),"approved"|"rejected"){p["status"].clone()}else{json!("pending")}});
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

#[cfg(test)]
mod tests {
    use super::*;
    const SECRET: &str = "shared-test-key";
    fn setup(dir: &std::path::Path, slots: &[&str]) -> App {
        let a = test_app(dir);
        store::save(
            &a.db(),
            &json!({"ownerName":"민지","freeSlots":slots,"preferredCuisines":["한식"],"location":"성수"}),
        )
        .unwrap();
        a.db()
            .execute(
                "INSERT INTO a2a_peers(id,name,endpoint_url,shared_secret,created_at) VALUES('peer_1','수진','http://127.0.0.1:9',?,?)",
                params![SECRET, now()],
            )
            .unwrap();
        a
    }
    fn headers(secret: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            "x-fin-a2a-secret-base64",
            STANDARD.encode(secret).parse().unwrap(),
        );
        h
    }
    fn negotiate(a: &App, secret: &str, body: V) -> Result<V> {
        incoming(a, &headers(secret), "negotiate", &body)
    }
    fn offer(slots: V) -> V {
        json!({"fromName":"수진","sessionId":"remote-1","topic":"저녁 약속","proposedSlots":slots})
    }
    fn session(a: &App, id: &str) -> V {
        store::one(&a.db(), "SELECT * FROM a2a_sessions WHERE id=?", id).unwrap()
    }
    fn code(e: anyhow::Error) -> u16 {
        e.downcast_ref::<Public>().map_or(0, |p| p.0)
    }

    #[test]
    fn overlapping_slot_is_agreed_and_waits_for_both_owners() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00", "토요일 12:00"]);
        // Whitespace and case are ignored when matching, and the offered text is echoed back
        // unchanged (as in the Bun server) so the proposer can verify it against its own offer.
        let r = negotiate(
            &a,
            SECRET,
            offer(json!(["금요일 18:00", "  토요일   12:00 "])),
        )
        .unwrap();
        assert_eq!(r["status"], "agreed");
        assert_eq!(r["matchedSlot"], "  토요일   12:00 ");
        let s = session(&a, txt(&r["sessionId"]));
        assert_eq!(s["status"], "awaiting_approval");
        assert_eq!(s["turns"].as_array().unwrap().len(), 2);
        assert_eq!(s["turns"][1]["kind"], "accept");
    }

    #[test]
    fn open_proposal_without_overlap_gets_one_counter_proposal() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let mut body = offer(json!(["금요일 18:00"]));
        body["preferredCuisines"] = json!(["한식", "양식"]);
        body["location"] = json!("홍대");
        let r = negotiate(&a, SECRET, body).unwrap();
        assert_eq!(r["status"], "counter");
        assert_eq!(r["matchedSlot"], "내일 19:00-21:00");
        assert_eq!(r["matchedVenue"], "홍대 추천 한식 식당");
        assert!(txt(&r["replyMessage"]).contains("역제안"));
        let s = session(&a, txt(&r["sessionId"]));
        assert_eq!(s["status"], "awaiting_approval");
        assert_eq!(s["proposedSlot"], "내일 19:00-21:00");
        assert_eq!(s["turns"][1]["kind"], "counter");
        // The approval card and session agree, so the UI can show and resolve it.
        assert!(records(&a.db(), txt(&r["sessionId"])).is_ok());
    }

    #[test]
    fn fixed_slot_or_venue_is_never_countered() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let mut fixed = offer(json!(["금요일 18:00"]));
        fixed["fixedSlot"] = json!(true);
        assert_eq!(code(negotiate(&a, SECRET, fixed).unwrap_err()), 409);
        let mut venue = offer(json!(["금요일 18:00"]));
        venue["venue"] = json!("하늘정원");
        assert_eq!(code(negotiate(&a, SECRET, venue).unwrap_err()), 409);
        // A fixed slot must be exactly one slot even if it overlaps.
        let mut many = offer(json!(["내일 19:00-21:00", "금요일 18:00"]));
        many["fixedSlot"] = json!(true);
        assert_eq!(code(negotiate(&a, SECRET, many).unwrap_err()), 409);
        let n: i64 = a
            .db()
            .query_row("SELECT count(*) FROM a2a_sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn replay_returns_the_same_session_and_changed_terms_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let body = offer(json!(["금요일 18:00"]));
        let first = negotiate(&a, SECRET, body.clone()).unwrap();
        let again = negotiate(&a, SECRET, body.clone()).unwrap();
        assert_eq!(first["sessionId"], again["sessionId"]);
        assert_eq!(again["status"], "counter");
        let n: i64 = a
            .db()
            .query_row("SELECT count(*) FROM a2a_sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        let mut changed = body;
        changed["topic"] = json!("다른 약속");
        assert_eq!(code(negotiate(&a, SECRET, changed).unwrap_err()), 409);
    }

    #[test]
    fn wrong_or_missing_shared_key_and_unknown_friend_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let body = offer(json!(["내일 19:00-21:00"]));
        assert_eq!(
            code(negotiate(&a, "tampered-key", body.clone()).unwrap_err()),
            401
        );
        assert_eq!(
            code(incoming(&a, &HeaderMap::new(), "negotiate", &body).unwrap_err()),
            401
        );
        let mut stranger = body;
        stranger["fromName"] = json!("낯선 사람");
        assert_eq!(code(negotiate(&a, SECRET, stranger).unwrap_err()), 401);
        let n: i64 = a
            .db()
            .query_row("SELECT count(*) FROM a2a_sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn a_counter_needs_both_owners_and_either_side_can_decline() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let r = negotiate(&a, SECRET, offer(json!(["금요일 18:00"]))).unwrap();
        let sid = txt(&r["sessionId"]).to_owned();
        let approval = txt(&session(&a, &sid)["approvalId"]).to_owned();
        let decide = |d: &str| {
            incoming(
                &a,
                &headers(SECRET),
                "decision",
                &json!({"fromName":"수진","sessionId":sid,"peerSessionId":"remote-1","decision":d}),
            )
        };
        // The friend agrees first: nothing is confirmed without our owner.
        decide("approved").unwrap();
        assert_eq!(session(&a, &sid)["status"], "awaiting_approval");
        // A decision for another remote session id is not accepted.
        let wrong = incoming(
            &a,
            &headers(SECRET),
            "decision",
            &json!({"fromName":"수진","sessionId":sid,"peerSessionId":"other","decision":"approved"}),
        );
        assert_eq!(code(wrong.unwrap_err()), 404);
        // Our owner approves as well: now it is confirmed.
        a.db()
            .execute(
                "UPDATE approvals SET status='approved',resolved_at=? WHERE id=?",
                params![now(), approval],
            )
            .unwrap();
        decide("approved").unwrap();
        assert_eq!(session(&a, &sid)["status"], "confirmed");

        // A second counter that the friend rejects is declined and cannot be revived.
        let mut other = offer(json!(["일요일 10:00"]));
        other["sessionId"] = json!("remote-2");
        let r2 = negotiate(&a, SECRET, other).unwrap();
        let sid2 = txt(&r2["sessionId"]).to_owned();
        incoming(&a, &headers(SECRET), "decision",
            &json!({"fromName":"수진","sessionId":sid2,"peerSessionId":"remote-2","decision":"rejected"})).unwrap();
        assert_eq!(session(&a, &sid2)["status"], "declined");
        incoming(&a, &headers(SECRET), "decision",
            &json!({"fromName":"수진","sessionId":sid2,"peerSessionId":"remote-2","decision":"approved"})).unwrap();
        assert_eq!(session(&a, &sid2)["status"], "declined");
    }

    async fn stub_peer(reply: V) -> String {
        let router = Router::new().route(
            "/api/a2a/negotiate",
            post(move |Json(_): Json<V>| {
                let reply = reply.clone();
                async move { Json(reply) }
            }),
        );
        serve_test(router).await
    }
    fn counter_reply() -> V {
        json!({"status":"counter","sessionId":"peer-session","responderName":"수진","matchedSlot":"토요일 15:00","matchedVenue":"성수 추천 한식 식당","replyMessage":"역제안드립니다."})
    }
    #[tokio::test]
    async fn open_proposal_accepts_a_counter_and_records_it() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let url = stub_peer(counter_reply()).await;
        a.db()
            .execute(
                "UPDATE a2a_peers SET endpoint_url=? WHERE id='peer_1'",
                [&url],
            )
            .unwrap();
        let r = propose(&a, &json!({"peerId":"peer_1","topic":"저녁 약속"}), None)
            .await
            .unwrap();
        assert_eq!(r["session"]["status"], "awaiting_approval");
        assert_eq!(r["session"]["proposedSlot"], "토요일 15:00");
        assert_eq!(r["session"]["turns"][1]["kind"], "counter");
        assert_eq!(r["approval"]["status"], "pending");
    }
    #[tokio::test]
    async fn fixed_slot_or_booking_never_accepts_a_counter() {
        let dir = tempfile::tempdir().unwrap();
        let a = setup(dir.path(), &["내일 19:00-21:00"]);
        let url = stub_peer(counter_reply()).await;
        a.db()
            .execute(
                "UPDATE a2a_peers SET endpoint_url=? WHERE id='peer_1'",
                [&url],
            )
            .unwrap();
        let fixed = propose(
            &a,
            &json!({"peerId":"peer_1","topic":"저녁 약속","slot":"내일 19:00-21:00"}),
            None,
        )
        .await;
        assert_eq!(code(fixed.unwrap_err()), 409);
        // An "agreed" reply must be one of the slots we offered.
        let mut sneaky = counter_reply();
        sneaky["status"] = json!("agreed");
        let url = stub_peer(sneaky).await;
        a.db()
            .execute(
                "UPDATE a2a_peers SET endpoint_url=? WHERE id='peer_1'",
                [&url],
            )
            .unwrap();
        let r = propose(&a, &json!({"peerId":"peer_1","topic":"저녁 약속"}), None).await;
        assert_eq!(code(r.unwrap_err()), 409);
        let n: i64 = a
            .db()
            .query_row("SELECT count(*) FROM a2a_sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }
}
