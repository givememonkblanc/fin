use crate::*;
use regex::Regex;
pub fn slot(s: &str) -> Option<String> {
    let re=Regex::new(r"(오늘|내일|모레|[0-9]{4}년\s*[0-9]{1,2}월\s*[0-9]{1,2}일)\s*(오전|오후|저녁|아침)?\s*([0-9]{1,2})시(?:\s*(반|[0-9]{1,2}분))?").ok()?;
    let mut found = re.captures_iter(s);
    let Some(c) = found.next() else {
        let v = Regex::new(r"\d{4}-\d\d-\d\d \d\d:\d\d").ok()?.find(s)?;
        return booking::parse_slot(&format!("{} KST", v.as_str())).ok();
    };
    if found.next().is_some() {
        return None;
    }
    let date = match &c[1] {
        v @ ("오늘" | "내일" | "모레") => (chrono::Utc::now()
            + chrono::Duration::hours(9)
            + chrono::Duration::days(if v == "오늘" {
                0
            } else if v == "내일" {
                1
            } else {
                2
            }))
        .format("%Y년 %m월 %d일")
        .to_string(),
        v => v.to_string(),
    };
    let m = match c.get(2).map(|v| v.as_str()) {
        Some("아침" | "오전") => "오전",
        Some(_) => "오후",
        None => "",
    };
    booking::parse_slot(&format!(
        "{date} {m} {}시{}",
        &c[3],
        c.get(4).map_or("", |v| v.as_str())
    ))
    .ok()
}
pub fn party(s: &str) -> Option<u64> {
    let re = Regex::new(r"([0-9]+|한|두|세|네|다섯|여섯)\s*명").ok()?;
    let mut matches = re.find_iter(s);
    let n = booking::party(matches.next()?.as_str())?;
    (matches.next().is_none() && n > 0).then_some(n)
}
const DEFAULT_PLACE_KEYWORDS: &[&str] = &[
    "파스타",
    "한정식",
    "한식",
    "일식",
    "스시",
    "초밥",
    "이탈리안",
    "프렌치",
    "중식",
    "양식",
    "스테이크",
    "한우",
    "고기",
    "삼겹살",
    "갈비",
    "피자",
    "호텔 뷔페",
    "뷔페",
    "카페",
    "레스토랑",
    "식당",
    "맛집",
];

fn query(s: &str) -> Option<String> {
    query_with_config(s, &DomainConfig::load())
}

fn query_with_config(s: &str, cfg: &DomainConfig) -> Option<String> {
    if !Regex::new("찾아|검색|비교|추천").ok()?.is_match(s)
        || Regex::new(r"검색.{0,5}(하지|말|금지)|찾지\s*(마|말)|https?://|감시|알림|예약\s*해|조율")
            .ok()?
            .is_match(s)
    {
        return None;
    }
    let mut terms: Vec<String> = DEFAULT_PLACE_KEYWORDS
        .iter()
        .map(|k| regex::escape(k))
        .collect();
    for extra in cfg.keywords.iter().chain(cfg.categories.iter()) {
        let t = extra.trim();
        if !t.is_empty() && t != "*" {
            let esc = regex::escape(t);
            if !terms.contains(&esc) {
                terms.push(esc);
            }
        }
    }
    terms.sort_by_key(|t| std::cmp::Reverse(t.len()));
    let pattern = format!(
        r"(?:^|[\s,])([가-힣]{{2,12}}?)(?:에서|에|의)?\s+(?:(?:인근|근처|주변|부근|쪽|리뷰 많은)\s+)?({})(?:집들?)?",
        terms.join("|")
    );
    let re = Regex::new(&pattern).ok()?;
    let mut matches = re.captures_iter(s);
    let c = matches.next()?;
    let rest = &s[c.get(0)?.end()..];
    let invalid = "오늘 내일 모레 저녁 점심 아침 근처 주변 괜찮은 좋은 맛있는 조용한 있는 많은 우리 가까운 추천 검색 일단 에서";
    if matches.next().is_some()
        || rest
            .chars()
            .next()
            .is_some_and(|ch| !ch.is_whitespace() && !"을를중도,?.".contains(ch))
        || invalid.split_whitespace().any(|v| v == &c[1])
        || c[1].ends_with(['랑', '님'])
    {
        return None;
    }
    Some(format!("{} {}", &c[1], &c[2]))
}
#[derive(Clone, Debug)]
struct DomainConfig {
    categories: Vec<String>,
    keywords: Vec<String>,
    criteria: Vec<String>,
}

impl Default for DomainConfig {
    fn default() -> Self {
        Self {
            categories: vec!["restaurant".to_owned()],
            keywords: Vec::new(),
            criteria: vec!["주차".to_owned(), "단체 이용 가능".to_owned()],
        }
    }
}

impl DomainConfig {
    fn from_json(val: &V) -> Self {
        let mut cfg = Self::default();
        if let Some(arr) = val["placeCategories"].as_array() {
            let parsed: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            if !parsed.is_empty() {
                cfg.categories = parsed;
            }
        }
        if let Some(arr) = val["placeKeywords"].as_array() {
            cfg.keywords = arr
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
        }
        if let Some(arr) = val["criteria"].as_array() {
            let parsed: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            if !parsed.is_empty() {
                cfg.criteria = parsed;
            }
        }
        cfg
    }

    fn load() -> Self {
        let mut cfg = if let Ok(path) = std::env::var("FIN_DOMAINS_FILE")
            && !path.trim().is_empty()
            && let Ok(raw) = std::fs::read_to_string(path.trim())
            && let Ok(val) = serde_json::from_str::<V>(&raw)
        {
            Self::from_json(&val)
        } else {
            Self::default()
        };
        if let Ok(raw) = std::env::var("FIN_PLACE_CATEGORIES") {
            let parsed: Vec<String> = raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            if !parsed.is_empty() {
                cfg.categories = parsed;
            }
        }
        cfg
    }
}

pub fn active_domain_config_json() -> V {
    let cfg = DomainConfig::load();
    json!({
        "placeCategories": cfg.categories,
        "criteria": cfg.criteria,
    })
}

#[cfg(test)]
fn parse(html: &str, q: &str, criteria: &[&str], phone_required: bool) -> Result<V> {
    parse_with_categories(
        html,
        q,
        criteria,
        phone_required,
        &DomainConfig::load().categories,
    )
}

fn parse_with_categories(
    html: &str,
    q: &str,
    criteria: &[&str],
    phone_required: bool,
    allowed_categories: &[String],
) -> Result<V> {
    let mut seen = HashSet::new();
    let mut choices = std::collections::BTreeMap::new();
    let dirty = Regex::new(r"(?i)</?mark>|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]")?;
    let clean = |v: &V, n| clip(dirty.replace_all(txt(v), "").trim(), n);
    let direct = Regex::new(r"^(02|0[346][0-9]|05[1-9]|070)-?[0-9]{3,4}-?[0-9]{4}$")?;
    let photo =
        Regex::new(r"^https://(ldb|naverbooking)-phinf\.pstatic\.net/[A-Za-z0-9_%./-]{1,600}$")?;
    for c in Regex::new(r"__APOLLO_STATE__\s*=\s*(\{[^\n]*?\});[ \t]*(?:\r?\n|</script>|$)")?
        .captures_iter(html)
    {
        let Ok(V::Object(items)) = serde_json::from_str(&c[1]) else {
            continue;
        };
        for (key, item) in items {
            let cat = item["businessCategory"].as_str().unwrap_or("");
            let category_allowed = allowed_categories.iter().any(|c| c == "*" || c == cat);
            if item["__typename"] != "PlaceListBusinessesItem"
                || !category_allowed
                || (!item["isAd"].is_null() && item["isAd"] != false)
                || (!item["adId"].is_null() && item["adId"] != "")
            {
                continue;
            }
            let id = item["id"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| item["id"].to_string());
            let name = clean(&item["name"], 60);
            let addr = format!(
                "{} {}",
                clean(&item["commonAddress"], 45),
                clean(&item["roadAddress"], 65)
            );
            if id.is_empty()
                || id.len() > 16
                || !id.bytes().all(|b| b.is_ascii_digit())
                || !(key == format!("PlaceListBusinessesItem:{id}")
                    || key == format!("PlaceListBusinessesItem:{id}:{id}"))
                || name.is_empty()
                || name.contains(['<', '>'])
                || addr.trim().is_empty()
            {
                continue;
            }
            let phone = [txt(&item["phone"]), txt(&item["virtualPhone"])]
                .into_iter()
                .find(|v| direct.is_match(v))
                .unwrap_or("");
            if phone_required && phone.is_empty() {
                continue;
            }
            seen.insert(id.clone());
            if !criteria
                .iter()
                .all(|s| txt(&item["options"]).split(',').any(|v| v.trim() == *s))
            {
                continue;
            }
            let reviews = item["visitorReviewCount"]
                .as_u64()
                .or_else(|| {
                    txt(&item["visitorReviewCount"])
                        .replace(',', "")
                        .parse()
                        .ok()
                })
                .filter(|v| *v <= 9007199254740991)
                .unwrap_or(0);
            let mut place = json!({"id":id,"name":name,"address":addr.trim(),"phone":phone,"category":clean(&item["category"],25),"reviews":reviews});
            if photo.is_match(txt(&item["imageUrl"])) {
                place["photo"] = item["imageUrl"].clone()
            }
            choices.insert(id, place);
        }
    }
    let mut choices: Vec<_> = choices.into_values().collect();
    choices.sort_by_key(|v| std::cmp::Reverse(v["reviews"].as_u64()));
    let total = choices.len();
    choices.truncate(3);
    Ok(
        json!({"query":q,"compared":seen.len(),"criteria":criteria,"total":total,"choices":choices,"checkedAt":now()}),
    )
}
async fn search(a: &App, q: &str, s: &str, phone: bool) -> Result<V> {
    let mut r = a
        .http
        .get("https://search.naver.com/search.naver")
        .query(&[("query", q)])
        .header("Accept-Language", "ko-KR")
        .timeout(Duration::from_secs(8))
        .send()
        .await?;
    anyhow::ensure!(r.status().is_success());
    let mut bytes = Vec::new();
    while let Some(chunk) = r.chunk().await? {
        anyhow::ensure!(bytes.len() + chunk.len() <= 8000000);
        bytes.extend_from_slice(&chunk)
    }
    let dom = DomainConfig::load();
    let criteria: Vec<&str> = dom
        .criteria
        .iter()
        .map(String::as_str)
        .filter(|v| v.split_whitespace().next().is_some_and(|w| s.contains(w)))
        .collect();
    parse_with_categories(
        std::str::from_utf8(&bytes)?,
        q,
        &criteria,
        phone,
        &dom.categories,
    )
}
pub async fn answer(a: &App, thread: &str, mid: &str, s: &str) -> Result<Option<(String, V)>> {
    let phone = Regex::new(r"전화(?:로|해|하|를|해서|걸|\s)|물어봐")?.is_match(s)
        && !Regex::new(r"전화.{0,8}(마|말|금지|안|번호)|검색만|취소|하지\s*마")?.is_match(s);
    let rank_re = Regex::new(r"첫\s*번째|두\s*번째|세\s*번째|[123]\s*(위|번)")?;
    let mut ranks = rank_re.find_iter(s);
    let rank = ranks.next().map(|m| match m.as_str().chars().next() {
        Some('두' | '2') => 1,
        Some('세' | '3') => 2,
        _ => 0,
    });
    let fresh = query(s);
    let data = if let Some(q) = &fresh {
        search(a, q, s, phone)
            .await
            .map_err(|_| err(502, "네이버 장소 검색 결과를 확인할 수 없어요."))?
    } else if rank.is_some() && (phone || s.contains("리뷰")) {
        let history = store::history(&a.db(), thread, 12)?;
        let Some(d) = history.iter().rev().skip(2).find_map(|m| {
            m["steps"]
                .as_array()?
                .iter()
                .find_map(|step| step.get("places"))
        }) else {
            return Err(err(409, "이 대화에서 최근 검색한 매장을 확인할 수 없어요."));
        };
        if !(0..900000).contains(&(now() - d["checkedAt"].as_i64().unwrap_or(0))) {
            return Err(err(409, "검색 결과가 오래됐어요. 다시 검색해 주세요."));
        }
        d.clone()
    } else {
        return Ok(None);
    };
    let mut step = json!({"id":id(),"tool":"place_search","label":"네이버 장소 비교","status":"done","places":data});
    let list = data["choices"].as_array().context("choices")?;
    if list.is_empty() {
        step["status"] = json!("error");
        return Ok(Some(("조건에 맞는 매장을 확인할 수 없어요.".into(), step)));
    }
    let index = rank.unwrap_or(0);
    let place = list
        .get(index)
        .ok_or_else(|| err(400, "검색 결과에 없는 순위예요."))?;
    let mut text = list
        .iter()
        .enumerate()
        .map(|(i, v)| format!("{}. {} · 리뷰 {}개", i + 1, txt(&v["name"]), v["reviews"]))
        .collect::<Vec<_>>()
        .join("\n");
    if phone {
        if ranks.next().is_some()
            || list
                .iter()
                .enumerate()
                .any(|(i, v)| i != index && s.contains(txt(&v["name"])))
            || s.contains("예약해")
            || Regex::new(r"[0-9]{2,3}-?[0-9]{3,4}-?[0-9]{4}")?.is_match(s)
        {
            return Err(err(409, "문의할 매장 한 곳을 지정해 주세요."));
        }
        let seat = ["별실", "룸", "창가", "테라스", "좌석", "일반석"]
            .into_iter()
            .find(|x| s.contains(x));
        if let (Some(slot), Some(n), Some(seat), Some(number)) = (
            slot(s),
            party(s),
            seat,
            place["phone"].as_str().filter(|s| !s.is_empty()),
        ) {
            let call = services::create_call(
                a,
                &json!({"threadId":thread,"calleeName":place["name"],"phoneNumber":number,"slot":slot,"partySize":n,"seating":seat}),
                None,
            )?;
            a.db().execute(
                "UPDATE messages SET approval_id=? WHERE id=?",
                params![txt(&call["approval"]["id"]), mid],
            )?;
            text.push_str(&format!(
                "\n{}에 이용 가능 여부만 문의할게요. 발신하려면 승인해 주세요.",
                txt(&place["name"])
            ));
        } else {
            text.push_str("\n발신하려면 매장 직통번호와 날짜, 시간, 인원, 좌석이 필요해요.")
        }
    } else if fresh.is_none() {
        let diff = list[0]["reviews"]
            .as_u64()
            .unwrap_or(0)
            .abs_diff(place["reviews"].as_u64().unwrap_or(0));
        text = format!(
            "{}의 리뷰는 {}개로 1위와 {diff}개 차이예요.",
            txt(&place["name"]),
            place["reviews"]
        );
        return Ok(Some((
            text,
            json!({"id":id(),"tool":"place_compare","status":"done","label":"이전 검색 결과 비교"}),
        )));
    }
    Ok(Some((text, step)))
}
#[test]
fn filtered() {
    assert_eq!(
        query("민수랑 광화문 한정식집 찾아서 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘.")
            .as_deref(),
        Some("광화문 한정식")
    );
    assert_eq!(party("네 명"), Some(4));
    assert!(slot("내일 저녁 7시").unwrap().ends_with("19:00 KST"));
    assert!(query("종로 맛집 검색하지 마").is_none());
    let mut items = json!({});
    for (id, phone, ad) in [
        (1, "050-1234-5678", false),
        (2, "02-321-1234", true),
        (3, "02-333-1234", false),
    ] {
        items[format!("PlaceListBusinessesItem:{id}")] = json!({"id":id,"__typename":"PlaceListBusinessesItem","businessCategory":"restaurant","name":"<mark>식당</mark>","isAd":ad,"phone":phone,"options":"주차","commonAddress":"서울","visitorReviewCount":"1,000"});
    }
    let d = parse(
        &format!("__APOLLO_STATE__ = {items};</script>"),
        "광화문 한식",
        &["주차"],
        true,
    )
    .unwrap();
    assert_eq!(d["total"], 1);
    assert_eq!(d["choices"][0]["reviews"], 1000);
}

#[tokio::test]
async fn ranking_is_scoped_and_never_dials_without_approval() {
    let dir = tempfile::tempdir().unwrap();
    let a = test_app(dir.path());
    let data = json!({"query":"광화문 한정식","checkedAt":now(),"choices":[{"name":"식당가","phone":"02-555-0100","reviews":40},{"name":"식당나","phone":"02-555-0101","reviews":27}]});
    let mut m = json!({"role":"assistant","id":id(),"threadId":"default","createdAt":now(),"content":"순위","steps":[{"tool":"place_search","status":"done","places":data}]});
    store::message(&a.db(), &m).unwrap();
    let question = "두 번째 식당에 내일 저녁 7시 네 명 별실 되는지 전화로 물어봐 줘.";
    for (thread, s) in [
        ("other", question),
        (
            "default",
            "첫 번째나 두 번째에 내일 저녁 7시 네 명 별실 전화해 줘",
        ),
        (
            "default",
            "식당가 또는 두 번째에 내일 저녁 7시 네 명 별실 전화해 줘",
        ),
    ] {
        let result = agent::chat(a.clone(), thread.into(), json!({"text":s}), false)
            .await
            .unwrap();
        assert!(result["approvalId"].is_null());
    }
    let reply = agent::chat(a.clone(), "default".into(), json!({"text":question}), false)
        .await
        .unwrap();
    assert_eq!(reply["steps"][1]["tool"], "phone_call", "{reply}");
    let call = store::one(
        &a.db(),
        "SELECT * FROM calls WHERE approval_id=?",
        txt(&reply["approvalId"]),
    )
    .unwrap();
    assert_eq!(call["status"], "awaiting_approval");
    assert_eq!(call["phoneNumber"], "02-555-0101");
    assert_eq!(call["inquiry"]["partySize"], 4);
    m["id"] = json!(id());
    m["createdAt"] = json!(now());
    m["steps"][0]["places"]["checkedAt"] = json!(now() - 960000);
    store::message(&a.db(), &m).unwrap();
    let stale = agent::chat(a, "default".into(), json!({"text":question}), false)
        .await
        .unwrap();
    assert!(stale["approvalId"].is_null());
}

#[test]
fn custom_domain_config_unlocks_non_restaurant_categories() {
    let cfg = DomainConfig::from_json(&json!({
        "placeCategories": ["clinic", "cafe"],
        "placeKeywords": ["내과", "치과"],
        "criteria": ["예약", "주차"]
    }));
    assert_eq!(cfg.categories, vec!["clinic", "cafe"]);
    assert_eq!(
        query_with_config("강남 내과 찾아줘", &cfg).as_deref(),
        Some("강남 내과")
    );
    assert!(query_with_config("강남 내과 찾아줘", &DomainConfig::default()).is_none());
    let items = json!({
        "PlaceListBusinessesItem:101": {
            "id": "101",
            "__typename": "PlaceListBusinessesItem",
            "businessCategory": "clinic",
            "name": "연세내과",
            "isAd": false,
            "phone": "02-555-0199",
            "options": "예약,주차",
            "commonAddress": "서울",
            "visitorReviewCount": "420"
        }
    });
    let html = format!("__APOLLO_STATE__ = {items};</script>");
    // Default restaurant-only config skips clinics.
    let default_out = parse_with_categories(&html, "강남 내과", &[], true, &DomainConfig::default().categories).unwrap();
    assert_eq!(default_out["total"], 0);
    // Custom externalized config matches clinics cleanly.
    let custom_out = parse_with_categories(&html, "강남 내과", &["예약"], true, &cfg.categories).unwrap();
    assert_eq!(custom_out["total"], 1);
    assert_eq!(custom_out["choices"][0]["name"], "연세내과");
}
