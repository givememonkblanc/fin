use crate::*;

pub struct Advisor {
    url: String,
    model: String,
    key: String,
    http: reqwest::Client,
}
pub fn load() -> Option<Advisor> {
    let root = env("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(env("HOME")?).join(".config")))?;
    let cfg = std::fs::read_to_string(root.join("rustcode/config.toml"))
        .ok()?
        .parse::<toml::Table>()
        .ok()?;
    let value = |n: &str| Some(cfg.get(n)?.as_str()?.trim().to_owned());
    let base: String = value("default_base_url")?;
    if !regex::Regex::new(r"^http://127\.0\.0\.1(:[0-9]+)?/v1/?$")
        .ok()?
        .is_match(&base)
    {
        return None;
    }
    let model: String = value("default_model")?;
    let key: String =
        if local_or_web_url(&base).ok()?.port() == Some(8343) && root.join("remora/router.json").exists() {
            let k = std::fs::read_to_string(root.join("remora/fin.key"))
                .ok()?
                .trim()
                .to_owned();
            if k.len() < 24 {
                return None;
            }
            k
        } else {
            value("default_api_key")?
        };
    if model.is_empty() || key.is_empty() || !key.bytes().all(|x| x.is_ascii_graphic()) {
        return None;
    }
    Some(Advisor {
        url: format!("{}/chat/completions", base.trim_end_matches('/')),
        model,
        key,
        http: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .ok()?,
    })
}
const CONTRACT: &str = r#"실행이나 도구 호출 없이 다음 형식의 JSON만 반환하세요.
{"task":"약속조율|전화문의|매장예약|감시알림|중단","slot":null,"partySize":null,"preference":"earliest|latest|none"}
사용자가 마지막으로 허용한 목표 하나를 선택합니다. 단순 좌석 문의는 전화문의, 실제 매장 예약까지 요청하면 매장예약, 금지 또는 불명확하면 중단입니다. slot은 원문과 대조한 한국 시각 YYYY-MM-DD HH:mm, 범위나 calendarRequired면 null입니다. partySize는 매장에 문의하거나 예약할 명시적 인원만 정수, 그 외 null입니다. 예를 들어 친구와 내일 저녁 7시에 만나자는 요청은 약속조율이며 partySize=null, preference=none입니다. candidateKst가 원문과 일치하면 그대로 slot에 복사하세요. preference는 가장 이른 시각 earliest, 늦은 시각 latest, 그 외 none입니다."#;
impl Advisor {
    async fn read(&self, role: &str, input: &str, trace_id: &str) -> Result<V> {
        let mut post = self.http.post(&self.url).bearer_auth(&self.key);
        if !trace_id.is_empty() {
            post = post
                .header("x-trace-id", trace_id)
                .header("idempotency-key", uuid::Uuid::new_v4().to_string());
        }
        let response:V=post.json(&json!({"model":self.model,"temperature":0,"max_tokens":512,"stream":false,"response_format":{"type":"json_object"},"thinking":{"type":"disabled"},"messages":[{"role":"system","content":format!("{role}\n{CONTRACT}")},{"role":"user","content":input}]})).send().await?.error_for_status()?.json().await?;
        let c = &response["choices"][0];
        anyhow::ensure!(
            c["finish_reason"] == "stop"
                && (c["message"]["tool_calls"].is_null()
                    || c["message"]["tool_calls"] == json!([]))
        );
        let v: V = serde_json::from_str(req(&c["message"], "content")?)?;
        anyhow::ensure!(v.as_object().is_some_and(|o| {
            o.len() == 4
                && ["task", "slot", "partySize", "preference"]
                    .iter()
                    .all(|k| o.contains_key(*k))
        }));
        Ok(v)
    }
}
pub fn available(a: &App) -> bool {
    a.advisor.is_some() && agent::status(a)["available"] == true
}
pub async fn review(a: &App, s: &str, trace: &V) -> Result<V> {
    let Some(advisor) = &a.advisor else {
        return Err(err(503, "팀 모델 설정을 확인하세요."));
    };
    let calendar = regex::Regex::new("가장|빠른|이른|늦은|부터|사이|공통")?.is_match(s);
    let slot = if calendar {
        None
    } else {
        places::slot(s).map(|v| v.trim_end_matches(" KST").to_string())
    };
    let party = places::party(s);
    let data=json!({"request":s,"nowKst":(chrono::Utc::now()+chrono::Duration::hours(9)).format("%Y-%m-%d %H:%M").to_string(),"candidateKst":slot,"calendarRequired":calendar}).to_string();
    let trace_id = trace.as_str().unwrap_or("");
    let read = |phase: &'static str, role: &'static str| {
        let data = &data;
        async move {
            let start = now();
            let result = advisor.read(role, data, trace_id).await;
            if let Some(r) = &a.reef {
                r.phase(
                    trace,
                    phase,
                    if result.is_ok() { "ok" } else { "failed" },
                    now() - start,
                )
            }
            result
        }
    };
    let (p, r) = tokio::join!(
        read("fin_plan", "업무 계획자로서 최종 요청과 조건을 추출하세요."),
        read(
            "fin_review",
            "독립 검토자로서 정정이나 부정, 취소 여부를 확인하세요."
        )
    );
    let (Ok(p), Ok(r)) = (p, r) else {
        return Err(err(502, "팀 검토 응답을 확인할 수 없어 실행을 멈췄어요."));
    };
    let task = txt(&p["task"]);
    let allowed = match task {
        "약속조율" => "조율|약속|만날|공통",
        "전화문의" => "전화|발신|통화",
        "매장예약" => "예약",
        "감시알림" => "감시|알림|알려|확인해 줘",
        _ => return Err(err(409, "실행할 작업을 다시 알려 주세요.")),
    };
    let preference = if s.contains("늦은") {
        "latest"
    } else if s.contains("이른") || s.contains("빠른") {
        "earliest"
    } else {
        "none"
    };
    let expected_party = if matches!(task, "전화문의" | "매장예약") {
        party
    } else {
        None
    };
    let reason = if !regex::Regex::new(allowed)?.is_match(s)
        || regex::Regex::new(r"취소|중단|하지\s*마|하지\s*말아|하지\s*않")?.is_match(s)
        || p["task"] != r["task"]
    {
        "두 에이전트가 같은 작업을 확인하지 못해 멈췄어요. 원하는 작업을 한 가지로 알려 주세요."
    } else if p["slot"] != r["slot"] || p["slot"] != json!(slot) {
        "검토한 시간이 일치하지 않아요. 날짜와 시간을 한국 시각으로 알려 주세요."
    } else if p["partySize"] != r["partySize"] || p["partySize"] != json!(expected_party) {
        "검토한 인원이 일치하지 않아요. 매장 이용 인원을 다시 확인해 주세요."
    } else if p["preference"] != r["preference"] || p["preference"] != preference {
        "시간 선택 기준이 달라 실행을 멈췄어요. 원하는 시간대를 알려 주세요."
    } else {
        return Ok(p);
    };
    Err(err(409, reason))
}
