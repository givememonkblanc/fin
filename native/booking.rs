//! The durable boundary is a claimed message, never an LLM completion.
use crate::*;
use regex::Regex;
use store::{one, rows};
const PHASES: [&str; 9] = [
    "fin_lookup",
    "fin_watch",
    "fin_signal",
    "fin_stock",
    "fin_proposal",
    "fin_consent",
    "fin_dial",
    "fin_call",
    "fin_receipt",
];

pub fn validate(b: &V) -> Result<()> {
    let venue = req(b, "venue")?;
    req(b, "watcherId")?;
    let phone = b["phoneNumber"]
        .as_str()
        .ok_or_else(|| err(400, "전화번호 항목이 필요합니다."))?;
    if venue.chars().count() > 100
        || venue.contains(char::is_control)
        || !b["partySize"]
            .as_u64()
            .is_some_and(|n| (1..=999).contains(&n))
        || !phone.is_empty()
            && (!Regex::new(r"^\+?[0-9][0-9 -]*[0-9]$")?.is_match(phone)
                || !(7..=15).contains(&phone.bytes().filter(u8::is_ascii_digit).count()))
    {
        return Err(err(400, "매장, 인원, 전화번호를 확인해 주세요."));
    }
    Ok(())
}
fn stock(w: &V, text: &str, b: &V) -> Result<bool> {
    let labeled = Regex::new(r"^([^/|:：]{1,100}?)\s+[/|:：]\s+(.+)$")?;
    let status = if let Some(c) = labeled.captures(text) {
        if c[1].trim() != b["venue"] {
            return Ok(false);
        }
        c.get(2).unwrap().as_str()
    } else {
        text
    };
    if !jobs::evaluate(w,status)?.0||Regex::new(r"(?i)가능하지|매\s*진|품\s*절|불가|마감|종료|좌석\s*없|자리\s*없|sold\s*out|closed|unavailable|not\s+(currently\s+)?(open|available)|예정|내일|어제|다음\s*주|지난\s*주|이전\s*공지|취소\s*대기|[?？]")?.is_match(status){return Ok(false)}
    let seats = Regex::new(r"(?:잔여|남은(?:\s*좌석)?)\s*(\d+)\s*석")?;
    if let Some(n) = seats
        .captures_iter(status)
        .map(|c| c[1].parse::<u64>().unwrap_or(0))
        .min()
    {
        return Ok(n >= b["partySize"].as_u64().unwrap_or(u64::MAX));
    }
    Ok(Regex::new(r"(?i)(예약|예매|입장|신청|접수|이용)\s*가능(합니다|해요)?([!.。！]|$)|^(예약\s*재개|좌석\s*오픈|open|available)[.!]?$|(빈자리|취소표)\s*(있음|발생)([!.。！]|$)")?.is_match(status))
}
pub async fn available(a: &App, b: &V) -> Result<bool> {
    let key = req(b, "watcherId")?;
    let sql = "SELECT * FROM watchers WHERE id=? AND enabled=1 AND kind IN ('keyword_present','keyword_absent')";
    let w = one(&a.db(), sql, key)?;
    let text = jobs::read(a, &w).await?;
    let after = one(&a.db(), sql, key)?;
    Ok([
        "url",
        "kind",
        "targetValue",
        "renderMode",
        "intervalSec",
        "createdAt",
    ]
    .iter()
    .all(|k| w[*k] == after[*k])
        && stock(&w, &text, b)?)
}
fn advance(a: &App, p: &mut V, through: usize) {
    let mut n = p["done"].as_array().map_or(0, Vec::len);
    while n < through {
        let ts = now();
        let ms = (ts - p["startedAt"].as_i64().unwrap_or(ts)).clamp(0, 86400000);
        let Some(done) = p["done"].as_array_mut() else {
            return;
        };
        done.push(json!({"phase":PHASES[n],"ms":ms}));
        p["startedAt"] = json!(ts);
        if let Some(r) = &a.reef {
            r.phase(&p["trace"], PHASES[n], "ok", ms)
        }
        n += 1;
    }
}
fn save(
    a: &App,
    mid: &str,
    p: &mut V,
    state: &str,
    wait: &str,
    message: &str,
    approval: Option<&str>,
) -> Result<()> {
    p["state"] = json!(state);
    let obj = p.as_object_mut().context("booking")?;
    obj.remove("waitingFor");
    if matches!(state, "complete" | "blocked") || obj.contains_key("sessionId") {
        obj.remove("resume");
    }
    if state == "waiting" {
        p["waitingFor"] = json!(wait);
    }
    if state == "blocked" {
        p["stopReason"] = json!(wait);
        if let Some(phase) = PHASES.get(p["done"].as_array().map_or(0, Vec::len))
            && let Some(r) = &a.reef
        {
            let status = match wait {
                "cancelled" | "rejected" => wait,
                "expired" => "timeout",
                _ => "failed",
            };
            r.phase(
                &p["trace"],
                phase,
                status,
                now() - p["startedAt"].as_i64().unwrap_or(now()),
            );
        }
    }
    let db = a.db();
    db.execute("UPDATE messages SET booking_json=?,content=?,approval_id=coalesce(?,approval_id) WHERE id=? AND coalesce(json_extract(booking_json,'$.state'),'') NOT IN ('blocked','complete')",
        params![p.to_string(),message,approval,mid])?;
    let m = one(&db, "SELECT * FROM messages WHERE id=?", mid)?;
    a.emit(json!({"type":"message_updated","threadId":m["threadId"],"message":m}));
    a.changed();
    Ok(())
}
fn future(slot: &str) -> bool {
    chrono::NaiveDateTime::parse_from_str(slot, "%Y-%m-%d %H:%M KST")
        .is_ok_and(|v| v.and_utc().timestamp_millis() - 9 * 3600000 > now())
}
// Rebuild the saved intent from local user messages, including a one-turn answer.
// A mutable checkpoint by itself must never authorize a peer request.
fn source_matches(db: &Connection, w: &V, r: &V, thread: &str, last: &V) -> Result<bool> {
    let mut answer = None;
    let mut content = txt(&last["content"]).to_owned();
    if let Some(c) = r.get("clarification") {
        if c["field"] != "partySize" || c["earlier"].as_array().is_some_and(|a| !a.is_empty()) {
            return Ok(false);
        }
        answer = party(&content);
        let user = one(
            db,
            "SELECT * FROM messages WHERE id=? AND role='user'",
            req(c, "requestId")?,
        )?;
        if user["threadId"] != thread || answer.is_none() {
            return Ok(false);
        }
        content = txt(&user["content"]).to_owned();
    }
    let offset = r["offset"].as_u64().unwrap_or(0) as usize;
    let units = content.encode_utf16().collect::<Vec<_>>();
    let original = String::from_utf16(units.get(offset..).context("offset")?)?;
    let Some(draft) = parse_request(&original, answer)? else {
        return Ok(false);
    };
    let peer = one(
        db,
        "SELECT name FROM a2a_peers WHERE id=?",
        req(r, "peerId")?,
    )?;
    Ok(draft["peerName"] == peer["name"]
        && ["slot", "partySize", "venue", "phoneNumber"]
            .iter()
            .all(|k| draft[*k] == r[*k])
        && ["kind", "targetValue", "intervalSec"]
            .iter()
            .all(|k| draft[*k] == w[*k])
        && web_url(req(&draft, "url")?)? == web_url(req(w, "url")?)?)
}
fn current(db: &Connection, w: &V, r: &V, thread: &str) -> Result<bool> {
    let last = one(
        db,
        "SELECT id,content FROM messages WHERE role='user' AND thread_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
        thread,
    )?;
    Ok(last["id"] == r["sourceId"]
        && w["enabled"] == true
        && future(txt(&r["slot"]))
        && store::vault(db)?["freeSlots"]
            .as_array()
            .is_some_and(|s| s.contains(&r["slot"]))
        && meeting::fingerprint(db, w, req(r, "peerId")?)? == r["fingerprint"]
        && source_matches(db, w, r, thread, &last)?)
}
pub fn before_send(a: &App, c: &V) -> Result<()> {
    let db = a.db();
    let p = &c["plan"];
    let w = one(
        &db,
        "SELECT * FROM watchers WHERE id=?",
        req(p, "watcherId")?,
    )?;
    if !current(&db, &w, &p["resume"], req(c, "thread")?)? {
        return Err(err(409, "요청이나 감시 조건이 변경됐습니다."));
    }
    let claimed=db.execute("UPDATE messages SET booking_json=json_set(booking_json,'$.state','running') WHERE id=? AND booking_json=?",
        params![req(c,"id")?,req(c,"raw")?])?;
    if claimed != 1 {
        return Err(err(409, "이미 처리 중인 제안입니다."));
    }
    Ok(())
}
fn load(db: &Connection, k: &str, value: &str) -> Result<Vec<V>> {
    rows(
        db,
        &format!(
            "SELECT id,thread_id,booking_json AS raw FROM messages WHERE json_extract(booking_json,'$.{k}')=? AND json_extract(booking_json,'$.state') IN ('waiting','running')"
        ),
        [value],
    )
}
pub async fn resume(a: &App, key: &str) -> Result<()> {
    let items = load(&a.db(), "watcherId", key)?;
    for item in items {
        let mid = txt(&item["id"]);
        let thread = txt(&item["threadId"]);
        let mut p: V = serde_json::from_str(req(&item, "raw")?)?;
        if p["state"] != "waiting" || !matches!(txt(&p["waitingFor"]), "signal" | "retry") {
            continue;
        }
        let w = one(&a.db(), "SELECT * FROM watchers WHERE id=?", key)?;
        let r = p["resume"].clone();
        if r.is_object() && !future(txt(&r["slot"])) {
            save(
                a,
                mid,
                &mut p,
                "blocked",
                "expired",
                "약속 시각이 지나 제안을 중단했습니다.",
                None,
            )?;
            continue;
        }
        if w["enabled"] != true
            || r.is_object() && !current(&a.db(), &w, &r, thread).unwrap_or(false)
        {
            save(
                a,
                mid,
                &mut p,
                "blocked",
                "cancelled",
                "요청·감시·친구 또는 일정이 바뀌어 제안을 중단했습니다.",
                None,
            )?;
            continue;
        }
        if w["lastStatus"] == "error" {
            let n = p["readFailures"].as_u64().unwrap_or(0) + 1;
            p["readFailures"] = json!(n);
            if n >= 3 {
                save(
                    a,
                    mid,
                    &mut p,
                    "blocked",
                    "failed",
                    "연속 세 번 읽지 못해 예약을 중단했습니다.",
                    None,
                )?
            } else {
                save(
                    a,
                    mid,
                    &mut p,
                    "waiting",
                    "retry",
                    "다음 감시 주기에 다시 확인합니다.",
                    None,
                )?
            }
            continue;
        }
        p["readFailures"] = json!(0);
        if w["lastStatus"] != "triggered" {
            save(
                a,
                mid,
                &mut p,
                "waiting",
                "signal",
                "감시 조건을 기다리고 있습니다.",
                None,
            )?;
            continue;
        }
        if !r.is_object()
            || txt(&r["phoneNumber"]).is_empty()
            || p["done"].as_array().is_none_or(|v| {
                v.len() != 2 || v[0]["phase"] != "fin_lookup" || v[1]["phase"] != "fin_watch"
            })
        {
            save(
                a,
                mid,
                &mut p,
                "waiting",
                "review",
                "감시 조건이 충족됐습니다. 매장과 약속 조건을 직접 확인해 주세요.",
                None,
            )?;
            continue;
        }
        let payload = json!({"threadId":thread,"peerId":r["peerId"],"slot":r["slot"],"topic":"예약","booking":{"watcherId":key,"venue":r["venue"],"partySize":r["partySize"],"phoneNumber":r["phoneNumber"]}});
        let checkpoint = json!({"id":mid,"raw":item["raw"],"thread":thread,"plan":p});
        let reply = meeting::propose(a, &payload, Some(&checkpoint)).await;
        let raw = one(
            &a.db(),
            "SELECT booking_json AS raw FROM messages WHERE id=?",
            mid,
        )?;
        if raw["raw"] == item["raw"] {
            if !current(&a.db(), &w, &r, thread).unwrap_or(false) {
                save(
                    a,
                    mid,
                    &mut p,
                    "blocked",
                    "cancelled",
                    "감시나 요청이 바뀌어 중단했습니다.",
                    None,
                )?;
            } else if reply.is_err() {
                save(
                    a,
                    mid,
                    &mut p,
                    "waiting",
                    "signal",
                    "재고를 재확인하지 못해 감시를 계속합니다.",
                    None,
                )?;
            }
            continue;
        }
        if serde_json::from_str::<V>(txt(&raw["raw"]))?["state"] != "running" {
            continue;
        }
        match reply {
            Ok(v) => {
                advance(a, &mut p, 5);
                p["sessionId"] = v["session"]["id"].clone();
                save(
                    a,
                    mid,
                    &mut p,
                    "waiting",
                    "both",
                    "두 분의 약속 승인을 기다립니다. 발신은 별도 승인이 필요합니다.",
                    v["approval"]["id"].as_str(),
                )?;
                reconcile(a, req(&v["session"], "id")?)?;
            }
            Err(_) => save(
                a,
                mid,
                &mut p,
                "blocked",
                "unknown_effect",
                "제안 결과를 확인하지 못했습니다. 자동 재전송하지 않습니다.",
                None,
            )?,
        }
    }
    Ok(())
}
pub fn stop_watch(a: &App, key: &str) -> Result<()> {
    let items = load(&a.db(), "watcherId", key)?;
    for item in items {
        let mut p: V = serde_json::from_str(req(&item, "raw")?)?;
        if p["sessionId"].is_null() {
            save(
                a,
                txt(&item["id"]),
                &mut p,
                "blocked",
                "cancelled",
                "감시를 중지해 제안을 취소했습니다.",
                None,
            )?
        }
    }
    Ok(())
}
pub fn restore(a: &App) -> Result<()> {
    let items = rows(
        &a.db(),
        "SELECT id,booking_json AS raw FROM messages WHERE json_extract(booking_json,'$.state') IN ('waiting','running')",
        [],
    )?;
    for item in items {
        let mid = txt(&item["id"]);
        let mut p: V = serde_json::from_str(req(&item, "raw")?)?;
        if let Some(key) = p["sessionId"].as_str() {
            reconcile(a, key)?;
        } else if p["state"] == "running" {
            save(
                a,
                mid,
                &mut p,
                "blocked",
                "unknown_effect",
                "재시작 전 결과가 불분명합니다. 자동으로 재전송하지 않습니다.",
                None,
            )?;
        } else if let Some(key) = p["watcherId"].as_str()
            && one(
                &a.db(),
                "SELECT id FROM watchers WHERE id=? AND enabled=1",
                key,
            )
            .is_err()
        {
            save(
                a,
                mid,
                &mut p,
                "blocked",
                "cancelled",
                "감시가 중단됐습니다.",
                None,
            )?;
        }
    }
    Ok(())
}

fn bound(s: &V, p: &V, c: &V, dial: &V) -> bool {
    let b = &p["details"]["booking"];
    let q = &c["booking"];
    let d = &dial["details"];
    s["status"] == "confirmed"
        && p["status"] == "approved"
        && p["details"]["peerDecision"] == "approved"
        && s["proposedVenue"] == b["venue"]
        && q["sessionId"] == s["id"]
        && q["slot"] == s["proposedSlot"]
        && q["watcherId"] == b["watcherId"]
        && q["partySize"] == b["partySize"]
        && c["calleeName"] == b["venue"]
        && (txt(&b["phoneNumber"]).is_empty() || c["phoneNumber"] == b["phoneNumber"])
        && dial["threadId"] == p["threadId"]
        && dial["category"] == "phone_call"
        && c["approvalId"] == dial["id"]
        && d["callId"] == c["id"]
        && ["mode", "goal", "phoneNumber", "calleeName"]
            .iter()
            .all(|k| d[*k] == c[*k])
        && ["sessionId", "watcherId", "slot", "partySize"]
            .iter()
            .all(|k| d["booking"][*k] == q[*k])
}
pub fn prepare(a: &App, key: &str, phone: &str) -> Result<V> {
    let (s, p) = meeting::records(&a.db(), key)?;
    let b = &p["details"]["booking"];
    if s["status"] != "confirmed"
        || p["status"] != "approved"
        || p["details"]["peerDecision"] != "approved"
        || !b.is_object()
        || s["proposedVenue"] != b["venue"]
    {
        return Err(err(409, "두 분의 승인과 일치하는 예약 정보가 필요합니다."));
    }
    validate(b)?;
    let assigned = txt(&b["phoneNumber"]);
    if !assigned.is_empty() && !phone.is_empty() && assigned != phone {
        return Err(err(409, "승인한 매장 전화번호와 다릅니다."));
    }
    let phone = if assigned.is_empty() { phone } else { assigned };
    let call = json!({"threadId":p["threadId"],"calleeName":b["venue"],"phoneNumber":phone,
      "goal":format!("{} {}명 예약을 요청하고 매장 확인번호를 받아 주세요.",txt(&s["proposedSlot"]),b["partySize"])});
    let link = json!({"sessionId":key,"watcherId":b["watcherId"],"slot":s["proposedSlot"],"partySize":b["partySize"]});
    let out = services::create_call(a, &call, Some(&link))?;
    reconcile(a, key)?;
    Ok(out)
}
pub async fn verify_dial(a: &App, dial: &V, c: &V) -> Result<()> {
    let key = req(&c["booking"], "sessionId")?;
    let (s, p) = meeting::records(&a.db(), key)?;
    let slot = txt(&s["proposedSlot"]);
    if !bound(&s, &p, c, dial)
        || slot.ends_with(" KST") && !future(slot)
        || !available(a, &p["details"]["booking"]).await?
    {
        return Err(err(
            409,
            "승인 정보 또는 잔여 좌석이 달라 발신하지 않았습니다.",
        ));
    }
    Ok(())
}
pub fn reconcile(a: &App, key: &str) -> Result<()> {
    let items = load(&a.db(), "sessionId", key)?;
    for item in items {
        let mid = txt(&item["id"]);
        let mut plan: V = serde_json::from_str(req(&item, "raw")?)?;
        let Ok((s, p)) = meeting::records(&a.db(), key) else {
            save(
                a,
                mid,
                &mut plan,
                "blocked",
                "failed",
                "약속 기록을 확인할 수 없습니다.",
                None,
            )?;
            continue;
        };
        let d = &p["details"];
        let approval = p["id"].as_str();
        if d["booking"]["watcherId"] != plan["watcherId"]
            || p["threadId"] != item["threadId"]
            || d["booking"]["venue"] != s["proposedVenue"]
            || s["status"] == "failed"
        {
            save(
                a,
                mid,
                &mut plan,
                "blocked",
                "failed",
                "약속과 예약 정보가 일치하지 않습니다.",
                None,
            )?;
            continue;
        }
        if s["status"] == "declined" || p["status"] == "rejected" || d["peerDecision"] == "rejected"
        {
            save(
                a,
                mid,
                &mut plan,
                "blocked",
                "rejected",
                "약속이 거절되어 발신하지 않았습니다.",
                approval,
            )?;
            continue;
        }
        if s["status"] != "confirmed"
            || p["status"] != "approved"
            || d["peerDecision"] != "approved"
        {
            let wait = if p["status"] == "approved" {
                "peer"
            } else if d["peerDecision"] == "approved" {
                "owner"
            } else {
                "both"
            };
            save(
                a,
                mid,
                &mut plan,
                "waiting",
                wait,
                "두 분의 승인을 기다립니다. 발신은 별도 승인이 필요합니다.",
                approval,
            )?;
            continue;
        }
        advance(a, &mut plan, 6);
        let call = one(
            &a.db(),
            "SELECT * FROM calls WHERE json_extract(booking_json,'$.sessionId')=?",
            key,
        );
        let Ok(c) = call else {
            save(
                a,
                mid,
                &mut plan,
                "waiting",
                "number",
                "약속이 확정됐습니다. 친구 탭에서 예약 전화번호를 확인해 주세요.",
                approval,
            )?;
            continue;
        };
        let dial = one(
            &a.db(),
            "SELECT * FROM approvals WHERE id=?",
            txt(&c["approvalId"]),
        )?;
        let ap = dial["id"].as_str();
        if !bound(&s, &p, &c, &dial) {
            save(
                a,
                mid,
                &mut plan,
                "blocked",
                "failed",
                "전화 승인 정보 불일치 · 예약 미확인",
                None,
            )?;
            continue;
        }
        if dial["status"] == "approved" {
            advance(a, &mut plan, 7)
        }
        let (state, wait, msg) = match (txt(&dial["status"]), txt(&c["status"])) {
            ("pending", "awaiting_approval") => (
                "waiting",
                "dial",
                "약속이 확정됐습니다. 발신 승인을 기다립니다.",
            ),
            ("approved", "dialing" | "in_progress") => {
                ("waiting", "call", "통화 결과를 기다립니다.")
            }
            ("approved", "completed") => {
                advance(a, &mut plan, 8);
                if c["mode"] != "simulator"
                    && c["providerSid"].is_string()
                    && !txt(&c["booking"]["reference"]).trim().is_empty()
                {
                    advance(a, &mut plan, 9);
                    ("complete", "", "매장 확인번호가 등록됐습니다.")
                } else if c["mode"] == "simulator" {
                    (
                        "waiting",
                        "receipt",
                        "모의 통화 종료 · 실제 예약이 아닙니다.",
                    )
                } else {
                    (
                        "waiting",
                        "receipt",
                        "통화 종료 · 매장 확인번호가 필요합니다.",
                    )
                }
            }
            ("rejected", _) | (_, "rejected") => ("blocked", "rejected", "발신이 거절됐습니다."),
            _ => (
                "blocked",
                "unknown_effect",
                "발신 결과 미확인 · 자동 재발신하지 않습니다.",
            ),
        };
        save(a, mid, &mut plan, state, wait, msg, ap)?;
    }
    Ok(())
}
pub fn receipt(a: &App, id: &str, b: &V) -> Result<V> {
    let reference = req(b, "reference")?;
    let c = {
        let db = a.db();
        let mut c = one(&db, "SELECT * FROM calls WHERE id=?", id)?;
        let booking = &c["booking"];
        if !booking.is_object()
            || c["mode"] == "simulator"
            || c["status"] != "completed"
            || !c["providerSid"].is_string()
            || c["providerSid"] != b["providerSid"]
            || c["calleeName"] != b["venue"]
            || booking["slot"] != b["slot"]
            || booking["partySize"] != b["partySize"]
            || reference.chars().count() > 100
            || reference.contains(char::is_control)
            || booking.get("reference").is_some_and(|r| r != reference)
        {
            return Err(err(409, "매장 확인번호와 통화 기록을 확인해 주세요."));
        }
        let (s, p) = meeting::records(&db, req(booking, "sessionId")?)?;
        let dial = one(
            &db,
            "SELECT * FROM approvals WHERE id=?",
            req(&c, "approvalId")?,
        )?;
        if dial["status"] != "approved" || !bound(&s, &p, &c, &dial) {
            return Err(err(409, "승인 정보 불일치"));
        }
        c["booking"]["reference"] = json!(reference);
        c["summary"] = json!(format!("예약 확인번호 등록 · {reference}"));
        db.execute(
            "UPDATE calls SET booking_json=?,summary=? WHERE id=?",
            params![c["booking"].to_string(), txt(&c["summary"]), id],
        )?;
        c
    };
    if let Some(r) = &a.reef {
        r.safe(r.call(&c))
    }
    a.emit(json!({"type":"call_updated","call":c}));
    reconcile(a, req(&c["booking"], "sessionId")?)?;
    Ok(json!({"call":c}))
}

// Only an explicit watch → proposal → call instruction can create this continuation.
// The page and the model can supply neither the recipient nor the contact details.
fn parse_request(text: &str, answer: Option<u64>) -> Result<Option<V>> {
    if !(text.contains("예약")
        && text.contains("마다")
        && text.contains("조율")
        && text.contains("전화"))
    {
        return Ok(None);
    }
    let pattern = Regex::new(
        r#"^\s*(https?://\S+?)\s*(?:에서)?\s*(\d+)\s*(초|분)마다\s*['"‘“]([^'"’”\r\n]{1,100})['"’”](?:이|가)?\s*(보이면|나오면|사라지면)\s+([^\s,]+?)(?:이랑|랑|와|과)\s+(.+?)(?:으로|로)?\s*조율(?:하고|한 뒤|해)\s*[,，]?\s*양쪽\s*승인\s*후\s+([^,\r\n]{1,100}?)\s*(\+?[0-9][0-9 -]{5,18}[0-9])?\s*에\s*(?:(\d{1,3})\s*명\s*)?전화\s*예약(?:해\s*줘|해\s*주세요|해|해줘요)[.!]?\s*$"#,
    )?;
    let c=pattern.captures(text).ok_or_else(||err(400,"예약하려면 주소, 감시 간격과 조건, 친구, 날짜·시간, 매장, 전화번호와 인원을 확인해 주세요. 양쪽 승인 후에만 발신을 요청합니다."))?;
    let url = web_url(&c[1])?;
    let secs = c[2]
        .parse::<u64>()
        .unwrap_or(0)
        .saturating_mul(if &c[3] == "분" { 60 } else { 1 });
    let slot = parse_slot(c[7].trim())?;
    let phone = c.get(9).map_or("", |m| m.as_str()).trim();
    let n = c
        .get(10)
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .or(answer);
    Ok(Some(
        json!({"url":url.as_str(),"kind":if &c[5]=="사라지면"{"keyword_absent"}else{"keyword_present"},"targetValue":c[4].trim(),
      "intervalSec":secs,"name":format!("{} 예약 감시",c[8].trim()),"peerName":&c[6],"slot":slot,"venue":c[8].trim(),"phoneNumber":phone,"partySize":n}),
    ))
}
pub fn parse_slot(raw: &str) -> Result<String> {
    let re = Regex::new(
        r"^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일\s*(오전|오후)?\s*(\d{1,2})시(?:\s*(반|\d{1,2}분))?$",
    )?;
    let slot = if let Some(c) = re.captures(raw) {
        let mut h = c[5].parse::<u32>()?;
        if let Some(m) = c.get(4) {
            if !(1..=12).contains(&h) {
                return Err(err(400, "시간을 확인해 주세요."));
            }
            h = h % 12 + if m.as_str() == "오후" { 12 } else { 0 };
        }
        let min = match c.get(6).map(|m| m.as_str()) {
            Some("반") => 30,
            Some(v) => v.trim_end_matches('분').parse::<u32>()?,
            _ => 0,
        };
        format!(
            "{}-{:02}-{:02} {h:02}:{min:02} KST",
            &c[1],
            c[2].parse::<u32>()?,
            c[3].parse::<u32>()?
        )
    } else {
        raw.to_owned()
    };
    if !future(&slot) {
        return Err(err(400, "미래의 예약 날짜와 시간을 KST로 확인해 주세요."));
    }
    Ok(slot)
}
pub fn party(s: &str) -> Option<u64> {
    let v = s
        .trim()
        .trim_end_matches(['.', '!'])
        .trim_end_matches("이요")
        .trim_end_matches("이에요")
        .trim();
    let n = v.strip_suffix('명')?.trim();
    match n {
        "한" => Some(1),
        "두" => Some(2),
        "세" => Some(3),
        "네" => Some(4),
        "다섯" => Some(5),
        "여섯" => Some(6),
        _ => n.parse().ok(),
    }
}
pub async fn from_chat(
    a: &App,
    thread: &str,
    mid: &str,
    request: &str,
) -> Result<Option<(String, V)>> {
    let history = store::history(&a.db(), thread, 4)?;
    let source = req(history.iter().rev().nth(1).context("source message")?, "id")?;
    let mut original = request;
    let mut answer = None;
    if history.len() == 4
        && history[0]["role"] == "user"
        && history[1]["role"] == "assistant"
        && history[1]["steps"][0]["tool"] == "fin_clarify"
        && history[1]["steps"][0]["id"] == format!("partySize_{}", txt(&history[0]["id"]))
        && now() - history[0]["createdAt"].as_i64().unwrap_or(0) < 900000
        && let Some(n) = party(request)
    {
        original = txt(&history[0]["content"]);
        answer = Some(n);
    }
    let Some(mut draft) = parse_request(original, answer)? else {
        return Ok(None);
    };
    if draft["partySize"].is_null() {
        return Ok(Some((
            "몇 명으로 예약할까요?".into(),
            json!({"id":format!("partySize_{source}"),"tool":"fin_clarify","label":"예약 인원 대기","status":"done"}),
        )));
    }
    draft["watcherId"] = json!("pending");
    validate(&draft)?;
    let peer = {
        let db = a.db();
        let peers = rows(
            &db,
            "SELECT id FROM a2a_peers WHERE name=?",
            [req(&draft, "peerName")?],
        )?;
        if peers.len() != 1
            || !store::vault(&db)?["freeSlots"]
                .as_array()
                .is_some_and(|s| s.contains(&draft["slot"]))
        {
            return Err(err(
                409,
                "친구 한 명과 내 가능 시간에 일치하는 일정을 확인해 주세요.",
            ));
        }
        let key = req(&peers[0], "id")?;
        meeting::fingerprint(&db, &draft, key)?;
        key.to_owned()
    };
    let w = jobs::create_watch(a, &draft)?;
    let key = req(&w, "id")?;
    let fingerprint = meeting::fingerprint(&a.db(), &w, &peer)?;
    let mut plan = json!({"trace":uuid::Uuid::new_v4().to_string(),"startedAt":now(),"watcherId":key,"done":[],
      "resume":{"sourceId":source,"started":now(),"offset":0,"peerId":peer,"slot":draft["slot"],"venue":draft["venue"],
      "partySize":draft["partySize"],"phoneNumber":draft["phoneNumber"],"fingerprint":fingerprint}});
    if answer.is_some() {
        plan["resume"]["clarification"] = json!({"requestId":history[0]["id"],"field":"partySize"})
    }
    advance(a, &mut plan, 2);
    save(
        a,
        mid,
        &mut plan,
        "waiting",
        "signal",
        "예약 조건을 확인 중입니다.",
        None,
    )?;
    if let Err(e) = jobs::check(a, key).await
        && e.downcast_ref::<Public>().is_none_or(|e| e.0 != 409)
    {
        return Err(e);
    }
    let saved = one(&a.db(), "SELECT * FROM messages WHERE id=?", mid)?;
    Ok(Some((
        txt(&saved["content"]).into(),
        json!({"id":id(),"tool":"watcher_add","label":"예약 감시 등록","status":"done"}),
    )))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn direct_request_only() {
        let query = "https://example.org/ 에서 60초마다 '입장 가능'이 보이면 수진이랑 2099년 6월 13일 오후 3시 반으로 조율하고 양쪽 승인 후 하늘정원 00000001234에 3명 전화 예약해줘.";
        let d = parse_request(query, None).unwrap().unwrap();
        assert_eq!(d["phoneNumber"], "00000001234");
        assert_eq!(d["partySize"], 3);
        assert_eq!(d["slot"], "2099-06-13 15:30 KST");
        assert_eq!(d["venue"], "하늘정원");
        assert_eq!(d["peerName"], "수진");
        assert_eq!(d["url"], "https://example.org/");
        assert!(parse_request(&format!("예시일 뿐입니다. {query}"), None).is_err());
        assert!(parse_request(&format!("{query} 취소"), None).is_err());
    }
    #[test]
    fn rejects_ambiguous_stock() {
        let w = json!({"kind":"keyword_present","targetValue":"예약"});
        let plan = json!({"partySize":3,"venue":"가게"});
        for s in [
            "예약 가능?",
            "예약 가능 예정",
            "다른 곳 / 예약 가능",
            "가게 / 예약 가능 잔여 2석",
            "매진 예약 가능",
        ] {
            assert!(!stock(&w, s, &plan).unwrap())
        }
        assert!(stock(&w, "가게 / 예약 가능 잔여 3석", &plan).unwrap());
    }
}
