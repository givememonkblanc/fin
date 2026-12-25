use crate::*;
use regex::Regex;
use std::sync::LazyLock;

fn ranges(s: &str) -> Vec<(String, u16, String, u16)> {
    static RANGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?-u:\b)([A-Z]{1,2})([0-9]{1,3})\s*[-–—~〜]\s*([A-Z]{1,2})([0-9]{1,3})(?-u:\b)",
        )
        .unwrap()
    });
    RANGE
        .captures_iter(&s.to_ascii_uppercase())
        .map(|c| {
            (
                c[1].into(),
                c[2].parse().unwrap(),
                c[3].into(),
                c[4].parse().unwrap(),
            )
        })
        .collect()
}

// Persist a single corroborated seat range, never a copy of the page.
pub fn page_step(request: &str, snapshot: &V, reply: &str) -> Result<V> {
    let host = web_url(txt(&snapshot["url"]))?
        .host_str()
        .unwrap_or_default()
        .to_owned();
    let mut step =
        json!({"id":id(),"tool":"fin_page","label":format!("{host} · 화면 확인"),"status":"done"});
    let text = txt(&snapshot["textExcerpt"]);
    if (request.contains("좌석") || request.contains("자리") || request.contains("몇 열"))
        && (text.contains("좌석")
            || text.contains("자리")
            || text.to_ascii_lowercase().contains("seat"))
        && let [observed] = ranges(text).as_slice()
        && observed.0 == observed.2
        && observed.1 <= observed.3
    {
        let claims = ranges(reply);
        if claims.iter().any(|claim| claim != observed) {
            return Err(err(
                409,
                "응답과 실제 화면의 좌석 번호가 달라 확인할 수 없어요.",
            ));
        }
        if !claims.is_empty() {
            step["seats"] = json!({"row":observed.0,"range":format!("{}{}–{}{}",observed.0,observed.1,observed.2,observed.3)});
        }
    }
    Ok(step)
}

pub fn previous_row(request: &str, previous: &V) -> Option<String> {
    static FOLLOW_UP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(그럼|그러면|그래서|방금|아까)?(그자리|그좌석|우리|우리는|그거|거기)?몇열(이야|이에요|이죠|이지|인데|인가요|에앉는거야|에앉아)?[?.!]*((방금|앞서|아까)(본|확인한)?(내용|정보|기록|결과)으로만(알려줘|답해줘|말해줘)?[.!]?)?$").unwrap()
    });
    if previous["role"] != "assistant"
        || !FOLLOW_UP.is_match(&request.split_whitespace().collect::<String>())
    {
        return None;
    }
    let steps = previous["steps"].as_array()?;
    if steps.iter().any(|s| s["status"] != "done") {
        return None;
    }
    let seats = &steps.iter().find(|s| s["tool"] == "fin_page")?["seats"];
    Some(format!(
        "{}열이에요. ({})",
        seats["row"].as_str()?,
        seats["range"].as_str()?
    ))
}

#[test]
fn only_reuse_confirmed_evidence() {
    let page = json!({"url":"https://example.org","textExcerpt":"좌석 C3 – C6"});
    assert!(page_step("좌석", &page, "C4-C7").is_err());
    let step = page_step("좌석", &page, "C3~C6").unwrap();
    let mut prior = json!({"role":"assistant","steps":[step]});
    assert_eq!(
        previous_row("그럼 몇 열이야? 방금 본 내용으로만 알려줘.", &prior).as_deref(),
        Some("C열이에요. (C3–C6)")
    );
    assert!(previous_row("몇 열이야? 다시 예약해", &prior).is_none());
    prior["steps"][0]["status"] = json!("error");
    assert!(previous_row("몇 열이야?", &prior).is_none());
}
