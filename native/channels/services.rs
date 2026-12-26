use crate::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use store::one;

fn hub(a: &App, path: &str, post: bool) -> Result<reqwest::RequestBuilder> {
    let v = a.v()?;
    let base = req(&v, "mantaHubUrl")?.trim_end_matches('/');
    let url = local_or_web_url(&format!("{base}/api/devices{path}"))?;
    let mut r = if post {
        a.http.post(url)
    } else {
        a.http.get(url)
    };
    let token = txt(&v["mantaHubToken"]);
    if !token.is_empty() {
        r = r.bearer_auth(token);
    }
    Ok(r)
}
pub async fn devices(a: &App) -> Result<V> {
    let mut list = vec![];
    if let Ok(builder) = hub(a, "", false)
        && let Ok(r) = builder.timeout(Duration::from_secs(2)).send().await
        && r.status().is_success()
    {
        for v in r.json::<Vec<V>>().await? {
            let mut d = v["capabilities"]
                .as_object()
                .map_or_else(|| v.clone(), |c| V::Object(c.clone()));
            if !d["node_id"].is_string() {
                continue;
            }
            d["online"] = json!(v["online"] == true);
            list.push(d);
        }
    } else {
        return Err(err(502, "Manta Hub 연결을 확인해 주세요."));
    }
    let value = json!(list);
    *a.devices.lock().unwrap() = value.clone();
    Ok(value)
}
fn device_path(node: &str, op: &str) -> Result<String> {
    if node.is_empty()
        || !node
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(err(400, "기기 ID를 확인하세요."));
    }
    Ok(format!("/{node}/{op}"))
}
pub async fn screen(a: &App, node: &str) -> Result<V> {
    let r = hub(a, &device_path(node, "screen")?, false)?
        .send()
        .await?
        .error_for_status()?;
    let mime = r
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    if !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
        return Err(err(502, "기기 화면 응답이 올바르지 않습니다."));
    }
    Ok(
        json!({"screenshotDataUrl":format!("data:{mime};base64,{}",STANDARD.encode(r.bytes().await?))}),
    )
}
pub async fn command(a: &App, node: &str, b: &V) -> Result<V> {
    let cmd = match req(b, "type")? {
        "click" if b["x"].is_u64() && b["y"].is_u64() => {
            json!({"action":"click","x":b["x"],"y":b["y"],"button":"left"})
        }
        "type_text" => json!({"action":"type_text","text":req(b,"text")?}),
        "key_press" => json!({"action":"key_press","key":req(b,"key")?}),
        "scroll" if b["delta_y"].is_i64() => json!({"action":"scroll","delta_y":b["delta_y"]}),
        "screenshot" => json!({"action":"screenshot"}),
        _ => return Err(err(400, "허용되지 않은 기기 명령입니다.")),
    };
    // Audit who/what only; typed text is recorded by length, never by content.
    let kind = txt(&cmd["action"]).to_string();
    let detail = if kind == "type_text" {
        format!(
            "기기 {node} · type_text {}자 · 사용자 직접 조작",
            txt(&cmd["text"]).chars().count()
        )
    } else {
        format!("기기 {node} · {kind} · 사용자 직접 조작")
    };
    store::audit(&a.db(), "user", "기기 명령", "user_action", &detail)?;
    let r: V = hub(a, &device_path(node, "command")?, true)?
        .json(&cmd)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(json!({"ok":r["ok"]==true,"output":r["output"]}))
}
pub fn peer(a: &App, key: Option<&str>, b: &V) -> Result<V> {
    let db = a.db();
    let key = if let Some(k) = key {
        let orig = one(&db, "SELECT * FROM a2a_peers WHERE id=?", k)?;
        if b.get("sharedSecret").is_some() && !b["sharedSecret"].is_string() {
            return Err(err(400, "공유 키 형식을 확인하세요."));
        }
        db.execute(
            "UPDATE a2a_peers SET shared_secret=coalesce(?,shared_secret),peer_group=? WHERE id=?",
            params![
                b["sharedSecret"].as_str(),
                b.get("group").unwrap_or(&orig["group"]).as_str(),
                k
            ],
        )?;
        k.to_string()
    } else {
        let k = id();
        let url = web_url(req(b, "endpointUrl")?)?;
        db.execute("INSERT INTO a2a_peers(id,name,endpoint_url,shared_secret,created_at,peer_group) VALUES(?,?,?,?,?,?)",params![k,req(b,"name")?,url.as_str().trim_end_matches('/'),b["sharedSecret"].as_str(),now(),b["group"].as_str()])?;
        k
    };
    Ok(
        json!({"peer":one(&db,"SELECT *,length(coalesce(shared_secret,''))>0 AS has_shared_secret FROM a2a_peers WHERE id=?",&key)?}),
    )
}
pub fn harness(request: Option<&str>) -> V {
    let mut tools = agent::tools();
    for t in &mut tools {
        t["name"] = json!(txt(&t["name"]).trim_start_matches("fin_"));
        t["risk"] = json!("승인 필요");
    }
    let mut skills = vec![];
    let mut selected = vec![];
    let mut names = vec![];
    for (name, title, trigger) in [
        ("browser", "웹 탐색", "페이지|버튼|https?://|브라우저"),
        ("watch", "웹 감시", "감시|마다|알려줘"),
        ("memory", "메모리", "기억|메모"),
        ("device", "기기", "기기|PC"),
    ] {
        let group: Vec<_> = tools
            .iter()
            .filter(|t| txt(&t["name"]).starts_with(name))
            .map(|t| t["name"].clone())
            .collect();
        skills.push(json!({"name":name,"title":title,"tools":group,"procedure":"사용자 요청과 일치하는 동작만 승인 후 한 번 실행합니다."}));
        if request.is_some_and(|q| regex::Regex::new(trigger).unwrap().is_match(q)) {
            selected.push(name);
            names.extend(group);
        }
    }
    if request.is_some() {
        json!({"skills":selected,"tools":names})
    } else {
        json!({"tools":tools,"skills":skills,"instructions":[{"id":"approval","title":"실행 승인","text":"도구 이름과 인자가 일치하는 승인만 한 번 사용합니다."}]})
    }
}
pub fn create_call(a: &App, b: &V, booking: Option<&V>) -> Result<V> {
    let v = a.v()?;
    let name = req(b, "calleeName")?;
    let phone = req(b, "phoneNumber")?;
    let mut goal = txt(&b["goal"]).trim().to_owned();
    let key = id();
    let mut inquiry = V::Null;
    if ["slot", "partySize", "seating"]
        .iter()
        .any(|k| b.get(k).is_some())
    {
        let slot = req(b, "slot")?;
        let seat = req(b, "seating")?;
        let n = b["partySize"].as_u64().unwrap_or(0);
        let expected = format!("{slot} {n}명 {seat} 이용 가능 여부만 문의, 예약 금지");
        if n == 0
            || seat.contains(char::is_control)
            || chrono::NaiveDateTime::parse_from_str(slot, "%Y-%m-%d %H:%M KST").is_err()
            || !goal.is_empty() && goal != expected
        {
            return Err(err(400, "문의할 날짜와 인원, 좌석을 확인하세요."));
        }
        goal = expected;
        inquiry = json!({"seating":seat,"slot":slot,"partySize":n});
    }
    if !(7..=15).contains(&phone.bytes().filter(u8::is_ascii_digit).count())
        || !regex::Regex::new(r"^\+?[0-9][0-9 -]*[0-9]$")?.is_match(phone)
        || goal.is_empty()
        || goal.chars().count() > 4000
    {
        return Err(err(400, "전화번호와 통화 목적을 확인해 주세요."));
    }
    let mode = match txt(&v["phoneProvider"]) {
        "katcloud" if valid_kat(&v) => "katcloud",
        "simulator" => "simulator",
        "auto" if twilio::valid(&v) && twilio::number(phone).is_some() => "twilio",
        "auto" if txt(&v["twilioAuthToken"]).is_empty() => "simulator",
        _ => {
            return Err(err(
                409,
                "Twilio 또는 KAT Cloud 회선 설정과 전화번호를 확인해 주세요.",
            ));
        }
    };
    let title = if mode == "simulator" {
        "모의 전화 승인"
    } else if mode == "twilio" {
        if twilio::realtime(&v) {
            "실제 Twilio 발신 승인 · 실시간 음성 및 전사"
        } else {
            "실제 Twilio 발신 승인 · 단방향 안내"
        }
    } else {
        "실제 KAT Cloud 발신 승인"
    };
    let revision = revision(a)?;
    let (call, p) = {
        let db = a.db();
        let tx = db.unchecked_transaction()?;
        if let Some(link) = booking {
            let prior = store::rows(
                &tx,
                "SELECT * FROM calls WHERE json_extract(booking_json,'$.sessionId')=?",
                [req(link, "sessionId")?],
            )?;
            if let Some(c) = prior.first() {
                if c["phoneNumber"] != phone {
                    return Err(err(409, "이전에 등록한 번호와 일치하지 않습니다."));
                }
                return Ok(json!({"call":c}));
            }
        }
        let ap = id();
        let ts = now();
        let mut details = json!({"callId":key,"mode":mode,"senderRevision":revision,"inquiry":inquiry,"calleeName":name,"phoneNumber":phone,"goal":goal});
        if let Some(link) = booking {
            details["booking"] = link.clone()
        }
        tx.execute("INSERT INTO approvals(id,thread_id,category,title,summary,details_json,status,created_at) VALUES(?,?,'phone_call',?,?,?,'pending',?)",
          params![ap,b["threadId"].as_str().unwrap_or("default"),title,format!("{name} · {phone} · {goal}"),details.to_string(),ts])?;
        tx.execute("INSERT INTO calls(id,callee_name,phone_number,goal,mode,status,transcript_json,approval_id,created_at,inquiry_json,booking_json) VALUES(?,?,?,?,?,'awaiting_approval',?,?,?,?,?)",
          params![key,name,phone,goal,mode,json!([{"speaker":"system","text":title,"ts":ts}]).to_string(),ap,ts,if inquiry.is_null(){None}else{Some(inquiry.to_string())},booking.map(V::to_string)])?;
        let c = one(&tx, "SELECT * FROM calls WHERE id=?", &key)?;
        let p = one(&tx, "SELECT * FROM approvals WHERE id=?", &ap)?;
        tx.commit()?;
        (c, p)
    };
    a.emit(json!({"type":"approval_created","approval":p}));
    a.emit(json!({"type":"call_updated","call":call}));
    Ok(json!({"call":call,"approval":p}))
}
pub fn revision(a: &App) -> Result<String> {
    Ok(a.db().query_row(
        "SELECT coalesce((SELECT value FROM kv WHERE key='sender_revision'),'')",
        [],
        |r| r.get(0),
    )?)
}
pub fn valid_kat(v: &V) -> bool {
    let key = txt(&v["katApiKey"]);
    !key.is_empty()
        && key.bytes().all(|c| c.is_ascii_graphic())
        && ["katGroupId", "katAgentId", "katChannelId"]
            .iter()
            .all(|k| {
                txt(&v[k])
                    .parse::<u64>()
                    .is_ok_and(|n| n > 0 && n <= 9007199254740991)
            })
        && regex::Regex::new("^[a-zA-Z_][a-zA-Z0-9_]{0,99}$")
            .unwrap()
            .is_match(txt(&v["katGoalField"]))
}
pub fn set_call(a: &App, key: &str, status: &str, sid: Option<&str>) -> Result<V> {
    let db = a.db();
    let end = (!matches!(status, "dialing" | "in_progress" | "unknown")).then(now);
    db.execute("UPDATE calls SET status=CASE WHEN status='in_progress' AND ?1='dialing' THEN status ELSE ?1 END,ended_at=?,provider_sid=coalesce(?,provider_sid) WHERE id=? AND ended_at IS NULL",params![status,end,sid,key])?;
    let call = one(&db, "SELECT * FROM calls WHERE id=?", key)?;
    drop(db);
    if let Some(r) = &a.reef {
        r.safe(r.call(&call));
    }
    a.emit(json!({"type":"call_updated","call":call}));
    if let Some(key) = call["booking"]["sessionId"].as_str() {
        booking::reconcile(a, key)?;
    }
    Ok(call)
}
async fn kat(a: &App, v: &V, c: &V, op: &str) -> Result<V> {
    if !valid_kat(v) {
        return Err(err(409, "KAT 설정 오류"));
    }
    let group = req(v, "katGroupId")?;
    let agent = req(v, "katAgentId")?.parse::<u64>()?;
    let channel = req(v, "katChannelId")?.parse::<u64>()?;
    let mut url = format!("https://api.katcloud.kr/group/{group}/ai-outbound/calls");
    if op != "dial" {
        let sid = uuid::Uuid::parse_str(req(c, "providerSid")?)?;
        url.push_str(&format!("/{sid}"));
        if op == "end" {
            url.push_str("/termination");
        }
    }
    let request=match op{"dial"=>a.http.post(url).header("Idempotency-Key",txt(&c["id"])).json(&json!({"agentId":agent,"callerChannelId":channel,"destination":c["phoneNumber"],"inputs":{(txt(&v["katGoalField"])):c["goal"]}})),"poll"=>a.http.get(url),_=>a.http.post(url)};
    if op == "dial"
        && let Some(r) = &a.reef
    {
        r.safe(r.begin(c));
    }
    let data: V = request
        .header("x-api-key", req(v, "katApiKey")?)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let r = &data["result"];
    let sid = req(r, "requestId")?;
    let normalize = |s: &str| s.replace([' ', '(', ')', '-'], "").replacen("+82", "0", 1);
    if !(data["code"] == 0 || data["code"] == "0")
        || uuid::Uuid::parse_str(sid).is_err()
        || op != "dial" && sid != c["providerSid"]
        || agent != r["agentId"]
        || channel != r["callerChannelId"]
        || normalize(txt(&r["destination"])) != normalize(txt(&c["phoneNumber"]))
    {
        return Err(err(502, "KAT 응답 불일치"));
    }
    let status = match txt(&r["status"]) {
        "ACCEPTED" | "QUEUED" | "DIALING" | "RINGING" => "dialing",
        "CONNECTED" | "IN_PROGRESS" => "in_progress",
        "COMPLETED" => "completed",
        "NO_ANSWER" => "no_answer",
        "BUSY" => "busy",
        "REJECTED" => "rejected",
        "CANCELED" => "canceled",
        "FAILED" => "failed",
        _ => "unknown",
    };
    set_call(a, txt(&c["id"]), status, Some(sid))
}
pub async fn hangup(a: &App, key: &str) -> Result<V> {
    store::audit(
        &a.db(),
        "user",
        "통화 종료",
        "user_action",
        &format!("통화 {key} · 사용자 직접 조작"),
    )?;
    let c = one(
        &a.db(),
        "SELECT * FROM calls WHERE id=? AND mode IN ('katcloud','twilio') AND ended_at IS NULL",
        key,
    )?;
    let p = one(
        &a.db(),
        "SELECT * FROM approvals WHERE id=?",
        txt(&c["approvalId"]),
    )?;
    if !key.starts_with("native_") || p["details"]["senderRevision"] != revision(a)? {
        return Err(err(409, "회선 설정이 변경됐어요."));
    }
    if c["mode"] == "twilio" {
        return Ok(json!({"call":twilio::hangup(a,&a.v()?,&c).await?}));
    }
    Ok(json!({"call":kat(a,&a.v()?,&c,"end").await?}))
}
pub async fn resolve(a: &App, key: &str, yes: bool) -> Result<V> {
    let p = one(&a.db(), "SELECT * FROM approvals WHERE id=?", key)?;
    if p["category"] == "a2a_plan" {
        let approval = agent::decide(a, key, yes)?;
        agent::expired(&approval)?;
        let synced = meeting::sync(a, req(&p["details"], "sessionId")?)
            .await
            .is_ok();
        return Ok(json!({"approval":approval,"synced":synced}));
    }
    if p["category"] != "phone_call" || p["status"] != "pending" {
        let approval = agent::decide(a, key, yes)?;
        agent::expired(&approval)?;
        return Ok(json!({"approval":approval}));
    }
    let cid = req(&p["details"], "callId")?;
    let original = one(&a.db(), "SELECT * FROM calls WHERE id=?", cid)?;
    let valid_target = original["approvalId"] == key
        && ["mode", "phoneNumber", "calleeName", "goal"]
            .iter()
            .all(|k| original[*k] == p["details"][*k]);
    let available = !yes
        || original["booking"].is_null()
        || booking::verify_dial(a, &p, &original).await.is_ok();
    let v = a.v()?;
    let valid = available && valid_target && p["details"]["senderRevision"] == revision(a)?;
    let choice = match (yes, valid) {
        (false, _) => agent::Choice::No,
        (true, true) => agent::Choice::Yes,
        (true, false) => agent::Choice::Invalid,
    };
    let approved = agent::decide_as(a, key, choice)?;
    let go = approved["status"] == "approved" && valid;
    let c = {
        let db = a.db();
        if db.execute("UPDATE calls SET status='dialing' WHERE id=? AND approval_id=? AND status='awaiting_approval'",params![cid,key])?!=1{agent::expired(&approved)?;return Ok(json!({"approval":approved}))}
        one(&db, "SELECT * FROM calls WHERE id=?", cid)?
    };
    if let Some(r) = &a.reef {
        r.safe(r.decision(&c, &approved))
    }
    if !go {
        set_call(a, cid, "rejected", None)?;
    } else if c["mode"] == "simulator" {
        let log = json!([{"speaker":"system","text":"모의 통화 · 실제 발신 없음","ts":now()},{"speaker":"fin","text":c["goal"],"ts":now()},{"speaker":"callee","text":"모의 통화입니다. 실제 이용 가능 여부는 확인되지 않았습니다.","ts":now()}]);
        a.db().execute(
            "UPDATE calls SET transcript_json=?,summary='모의 통화 완료' WHERE id=?",
            params![log.to_string(), cid],
        )?;
        set_call(a, cid, "completed", None)?;
    } else if c["mode"] == "twilio" && v["phoneProvider"] == "auto" && twilio::valid(&v) {
        twilio::follow(a.clone(), v, c, true);
    } else if c["mode"] == "katcloud" && v["phoneProvider"] == "katcloud" {
        let app = a.clone();
        tokio::spawn(async move {
            let mut call = c;
            for i in 0..100 {
                if i > 0 {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
                match kat(&app, &v, &call, if i == 0 { "dial" } else { "poll" }).await {
                    Ok(next) if matches!(txt(&next["status"]), "dialing" | "in_progress") => {
                        call = next
                    }
                    Ok(_) => return,
                    Err(_) => break,
                }
            }
            let _ = set_call(&app, txt(&call["id"]), "unknown", None);
        });
    }
    agent::expired(&approved)?;
    Ok(json!({"approval":approved}))
}
