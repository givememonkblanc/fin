//! Calendar sync: reads an iCalendar (.ics) feed from the vault's `calendarIcsUrl`
//! (an http(s) URL or a local file path) for the briefing and for A2A free slots.
//! Ported from `src/server/proactive/calendar.ts`. Same parser scope as the TS version:
//! SUMMARY, LOCATION, DTSTART and DTEND of VEVENT blocks. No RRULE, EXDATE or TZID support;
//! floating, TZID and all-day values are read in the server's local time zone.
use crate::*;
use chrono::{Datelike, Duration as Span, Local, LocalResult, NaiveDate, TimeZone, Timelike, Utc};
use regex::Regex;
use std::{sync::LazyLock, time::Instant};

const MAX_BYTES: usize = 5 << 20;
const FETCH_SECONDS: u64 = 8;
const CACHE_SECONDS: u64 = 120;
const MAX_REDIRECTS: usize = 3;
const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;

static CACHE: LazyLock<Mutex<HashMap<String, (Instant, Arc<String>)>>> =
    LazyLock::new(Default::default);
static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(FETCH_SECONDS))
        .redirect(reqwest::redirect::Policy::none());
    #[cfg(test)]
    let builder = builder.no_proxy();
    builder.build().expect("calendar client")
});
static FETCHING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

fn local_ms(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> Option<i64> {
    let naive = NaiveDate::from_ymd_opt(y, mo, d)?.and_hms_opt(h, mi, s)?;
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(t) => Some(t.timestamp_millis()),
        LocalResult::Ambiguous(first, _) => Some(first.timestamp_millis()),
        // A time skipped by a DST jump: use the same wall time after the jump, as JS Date does.
        LocalResult::None => Local
            .from_local_datetime(&(naive + Span::hours(1)))
            .earliest()
            .map(|t| t.timestamp_millis()),
    }
}
fn parse_date(raw: &str) -> Option<i64> {
    static DATE_TIME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$").unwrap());
    static DAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\d{4})(\d{2})(\d{2})$").unwrap());
    let v = raw.trim();
    let n = |c: &regex::Captures, i: usize| c[i].parse::<u32>().unwrap_or(u32::MAX);
    if let Some(c) = DATE_TIME.captures(v) {
        let y = c[1].parse::<i32>().ok()?;
        let (mo, d, h, mi, s) = (n(&c, 2), n(&c, 3), n(&c, 4), n(&c, 5), n(&c, 6));
        if c.get(7).is_some() {
            let naive = NaiveDate::from_ymd_opt(y, mo, d)?.and_hms_opt(h, mi, s)?;
            return Some(Utc.from_utc_datetime(&naive).timestamp_millis());
        }
        return local_ms(y, mo, d, h, mi, s);
    }
    let c = DAY.captures(v)?;
    local_ms(c[1].parse().ok()?, n(&c, 2), n(&c, 3), 9, 0, 0)
}
fn unescape(s: &str) -> String {
    static NEWLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\\n").unwrap());
    NEWLINE
        .replace_all(s, " ")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
        .trim()
        .to_owned()
}
fn time_label(ms: i64) -> String {
    let d = Local
        .timestamp_millis_opt(ms)
        .earliest()
        .unwrap_or_default();
    format!(
        "{}/{} {:02}:{:02}",
        d.month(),
        d.day(),
        d.hour(),
        d.minute()
    )
}
/// Events that end after `now_ms` and start within `horizon_days`, sorted by start.
pub fn parse(ics: &str, now_ms: i64, horizon_days: i64) -> Vec<V> {
    static FOLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n[ \t]").unwrap());
    let unfolded = FOLD.replace_all(ics, "");
    let window_end = now_ms + horizon_days * DAY_MS;
    let mut events: Vec<(i64, V)> = vec![];
    let (mut inside, mut summary, mut location) = (false, String::new(), String::new());
    let (mut start, mut end): (Option<i64>, Option<i64>) = (None, None);
    for raw in unfolded.split('\n') {
        let line = raw.trim();
        if line == "BEGIN:VEVENT" {
            (inside, summary, location, start, end) =
                (true, String::new(), String::new(), None, None);
            continue;
        }
        if line == "END:VEVENT" && inside {
            inside = false;
            if let (false, Some(s)) = (summary.is_empty(), start) {
                let e = end.unwrap_or(s + HOUR_MS);
                if e >= now_ms && s <= window_end {
                    let mut item =
                        json!({"summary":summary,"startMs":s,"endMs":e,"timeLabel":time_label(s)});
                    if !location.is_empty() {
                        item["location"] = json!(location);
                    }
                    events.push((s, item));
                }
            }
            continue;
        }
        if !inside {
            continue;
        }
        let Some(colon) = line.find(':') else {
            continue;
        };
        let key = line[..colon].to_uppercase();
        let key = key.split(';').next().unwrap_or("");
        let value = unescape(&line[colon + 1..]);
        match key {
            "SUMMARY" => summary = value,
            "LOCATION" => location = value,
            "DTSTART" => start = parse_date(&value),
            "DTEND" => end = parse_date(&value),
            _ => {}
        }
    }
    events.sort_by_key(|e| e.0);
    events.into_iter().map(|e| e.1).collect()
}

fn is_remote(source: &str) -> bool {
    let s = source.get(..8).unwrap_or(source).to_ascii_lowercase();
    s.starts_with("http://") || s.starts_with("https://")
}
async fn download(url: &str) -> Result<String> {
    let mut url = web_url(url)?;
    for _ in 0..=MAX_REDIRECTS {
        let mut res = CLIENT
            .get(url.clone())
            .header("User-Agent", "Fin-Calendar/0.3")
            .send()
            .await?;
        if res.status().is_redirection() {
            let to = res
                .headers()
                .get("location")
                .and_then(|h| h.to_str().ok())
                .unwrap_or("");
            let next = web_url(url.join(to)?.as_str())?;
            anyhow::ensure!(
                !(url.scheme() == "https" && next.scheme() == "http"),
                "downgrade"
            );
            url = next;
            continue;
        }
        anyhow::ensure!(res.status().is_success(), "Calendar HTTP {}", res.status());
        anyhow::ensure!(
            res.content_length().is_none_or(|n| n <= MAX_BYTES as u64),
            "too large"
        );
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await? {
            anyhow::ensure!(body.len() + chunk.len() <= MAX_BYTES, "too large");
            body.extend_from_slice(&chunk);
        }
        return Ok(String::from_utf8_lossy(&body).into_owned());
    }
    anyhow::bail!("too many redirects")
}
fn cached(source: &str) -> Option<Arc<String>> {
    let cache = CACHE.lock().unwrap();
    let (at, raw) = cache.get(source)?;
    (at.elapsed().as_secs() < CACHE_SECONDS).then(|| raw.clone())
}
async fn raw(source: &str) -> Result<Arc<String>> {
    if let Some(hit) = cached(source) {
        return Ok(hit);
    }
    let text = Arc::new(download(source).await?);
    CACHE
        .lock()
        .unwrap()
        .insert(source.into(), (Instant::now(), text.clone()));
    Ok(text)
}
fn read_file(path: &str) -> Result<String> {
    let meta = std::fs::metadata(path)?;
    anyhow::ensure!(
        meta.is_file() && meta.len() <= MAX_BYTES as u64,
        "not a small file"
    );
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
}
/// Events from `source` (URL or file path). Any failure yields an empty list, like the TS server.
pub async fn fetch(source: &str, now_ms: i64, horizon_days: i64) -> Vec<V> {
    let source = source.trim();
    if source.is_empty() {
        return vec![];
    }
    let text = if is_remote(source) {
        raw(source).await.map(|t| t.to_string())
    } else {
        read_file(source)
    };
    text.map(|t| parse(&t, now_ms, horizon_days))
        .unwrap_or_default()
}
/// Next five events for the briefing, from the already downloaded feed (never waits on the network).
pub fn upcoming(v: &V) -> Vec<V> {
    let source = txt(&v["calendarIcsUrl"]).trim();
    let text = if source.is_empty() {
        None
    } else if is_remote(source) {
        cached(source).map(|t| t.to_string())
    } else {
        read_file(source).ok()
    };
    let mut events = text.map(|t| parse(&t, now(), 7)).unwrap_or_default();
    events.truncate(5);
    events
}
/// Downloads the feed now (the explicit briefing refresh waits for it).
pub async fn prime(v: &V) {
    let source = txt(&v["calendarIcsUrl"]).trim();
    if is_remote(source) {
        let _ = raw(source).await;
    }
}
/// Downloads the feed in the background when the cache is stale, then tells the UI to reload.
pub fn refresh(a: &App, v: &V) {
    let source = txt(&v["calendarIcsUrl"]).trim().to_owned();
    if !is_remote(&source)
        || cached(&source).is_some()
        || tokio::runtime::Handle::try_current().is_err()
    {
        return;
    }
    if !FETCHING.lock().unwrap().insert(source.clone()) {
        return;
    }
    let a = a.clone();
    tokio::spawn(async move {
        let ok = raw(&source).await.is_ok();
        FETCHING.lock().unwrap().remove(&source);
        if ok {
            a.changed();
        }
    });
}

/// Lunch and dinner slots over the next three days that do not overlap any event.
pub fn free_slots(events: &[V], now_ms: i64) -> Vec<String> {
    let today = Local
        .timestamp_millis_opt(now_ms)
        .earliest()
        .unwrap_or_default()
        .date_naive();
    let labels = ["오늘", "내일", "모레"];
    let windows = [("12:00-14:00", 12, 14), ("19:00-21:30", 19, 21)];
    let mut slots = vec![];
    for (offset, label) in labels.iter().enumerate() {
        let Some(day) = today.checked_add_days(chrono::Days::new(offset as u64)) else {
            continue;
        };
        for (range, from, to) in windows {
            let at = |h: u32, m: u32| local_ms(day.year(), day.month(), day.day(), h, m, 0);
            let (Some(start), Some(end)) = (at(from, 0), at(to, 30)) else {
                continue;
            };
            if start < now_ms + 30 * 60_000 {
                continue;
            }
            let busy = events.iter().any(|e| {
                e["startMs"].as_i64().is_some_and(|s| s < end)
                    && e["endMs"].as_i64().is_some_and(|x| x > start)
            });
            if !busy {
                slots.push(format!("{label} {range}"));
            }
        }
    }
    slots
}
/// Calendar-derived free slots first, then the vault's own, without duplicates.
pub async fn merge_slots(v: &V, mine: Vec<V>) -> Vec<V> {
    let source = txt(&v["calendarIcsUrl"]).trim();
    if source.is_empty() {
        return mine;
    }
    let at = now();
    let computed = free_slots(&fetch(source, at, 4).await, at);
    let mut out: Vec<V> = vec![];
    for slot in computed.into_iter().map(V::from).chain(mine) {
        if !out.contains(&slot) {
            out.push(slot);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        local_ms(y, mo, d, h, mi, 0).unwrap()
    }
    fn ev(s: i64, e: i64) -> V {
        json!({"summary":"x","startMs":s,"endMs":e})
    }
    fn feed(events: &str) -> String {
        format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{events}END:VCALENDAR\r\n")
    }
    async fn serve(body: Vec<u8>) -> String {
        let body = Arc::new(body);
        serve_test(Router::new().route(
            "/cal.ics",
            get(move || {
                let b = body.clone();
                async move { (*b).clone() }
            }),
        ))
        .await
    }

    #[test]
    fn parses_events_like_the_bun_server() {
        let now = ms(2030, 11, 9, 0, 0);
        let ics = feed(concat!(
            "BEGIN:VEVENT\r\nSUMMARY:Team \\n sync\\, weekly\r\n LONG\r\nLOCATION:Room 4\\; east\r\n",
            "DTSTART:20301110T100000Z\r\nEND:VEVENT\r\n",
            "BEGIN:VEVENT\r\nSUMMARY:Lunch\r\nDTSTART;TZID=Asia/Seoul:20301109T120000\r\nDTEND;TZID=Asia/Seoul:20301109T130000\r\nEND:VEVENT\r\n",
            "BEGIN:VEVENT\r\nSUMMARY:Holiday\r\nDTSTART;VALUE=DATE:20301111\r\nEND:VEVENT\r\n",
            "BEGIN:VEVENT\r\nSUMMARY:Old\r\nDTSTART:20300101T000000Z\r\nEND:VEVENT\r\n",
            "BEGIN:VEVENT\r\nSUMMARY:Far away\r\nDTSTART:20301201T000000Z\r\nEND:VEVENT\r\n",
            "BEGIN:VEVENT\r\nDTSTART:20301110T100000Z\r\nEND:VEVENT\r\n",
        ));
        let events = parse(&ics, now, 7);
        let names: Vec<_> = events
            .iter()
            .map(|e| txt(&e["summary"]).to_owned())
            .collect();
        assert_eq!(names, ["Lunch", "Team   sync, weeklyLONG", "Holiday"]);
        assert_eq!(events[0]["startMs"], ms(2030, 11, 9, 12, 0));
        assert_eq!(events[0]["endMs"], ms(2030, 11, 9, 13, 0));
        assert_eq!(events[0]["timeLabel"], "11/9 12:00");
        assert!(events[0].get("location").is_none());
        let team = &events[1];
        assert_eq!(team["location"], "Room 4; east");
        let start = Utc
            .with_ymd_and_hms(2030, 11, 10, 10, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(team["startMs"], start);
        assert_eq!(team["endMs"], start + HOUR_MS);
        assert_eq!(events[2]["startMs"], ms(2030, 11, 11, 9, 0));
    }
    #[test]
    fn keeps_an_event_that_ends_exactly_now_and_one_that_starts_at_the_horizon() {
        let now = ms(2030, 11, 9, 12, 0);
        let ics = feed(&format!(
            "BEGIN:VEVENT\r\nSUMMARY:Ends now\r\nDTSTART:20301109T110000\r\nDTEND:20301109T120000\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nSUMMARY:Edge\r\nDTSTART:20301116T120000\r\nEND:VEVENT\r\n\
             BEGIN:VEVENT\r\nSUMMARY:Past\r\nDTSTART:20301109T100000\r\nDTEND:20301109T115959\r\nEND:VEVENT\r\n"
        ));
        let names: Vec<_> = parse(&ics, now, 7)
            .iter()
            .map(|e| txt(&e["summary"]).to_owned())
            .collect();
        assert_eq!(names, ["Ends now", "Edge"]);
    }
    #[test]
    fn malformed_input_never_panics_and_skips_bad_events() {
        let now = ms(2030, 11, 9, 0, 0);
        for ics in [
            "",
            "garbage \0 \u{1f600} no colon",
            "BEGIN:VEVENT\r\nSUMMARY:No end marker\r\nDTSTART:20301110T100000Z\r\n",
            "END:VEVENT\r\nBEGIN:VEVENT\r\nSUMMARY:x\r\nDTSTART:2030-11-10\r\nEND:VEVENT",
            "BEGIN:VEVENT\r\nSUMMARY:x\r\nDTSTART:20301340T250000Z\r\nEND:VEVENT",
            "BEGIN:VEVENT\r\nSUMMARY:x\r\nDTSTART:20300230\r\nEND:VEVENT",
            "BEGIN:VEVENT\r\nSUMMARY\r\nDTSTART\r\nEND:VEVENT",
            "BEGIN:VEVENT\r\nSUMMARY:x\r\nDTSTART:99999999999999999999T000000Z\r\nEND:VEVENT",
        ] {
            assert!(parse(ics, now, 7).is_empty(), "{ics:?}");
        }
        // An unterminated event is dropped, a later complete one is kept.
        let both = "BEGIN:VEVENT\r\nSUMMARY:lost\r\nBEGIN:VEVENT\r\nSUMMARY:kept\r\nDTSTART:20301110T100000Z\r\nEND:VEVENT";
        assert_eq!(parse(both, now, 7).len(), 1);
    }
    #[test]
    fn free_slots_skip_busy_windows_and_the_next_half_hour() {
        let now = ms(2030, 11, 9, 11, 40);
        let all = free_slots(&[], now);
        // Today's lunch starts in 20 minutes, which is inside the 30 minute lead time.
        assert_eq!(all.len(), 5);
        assert_eq!(all[0], "오늘 19:00-21:30");
        assert_eq!(all.last().unwrap(), "모레 19:00-21:30");
        let busy = [
            ev(ms(2030, 11, 10, 13, 59), ms(2030, 11, 10, 14, 30)),
            ev(ms(2030, 11, 9, 21, 30), ms(2030, 11, 9, 22, 0)),
        ];
        let slots = free_slots(&busy, now);
        assert!(!slots.contains(&"내일 12:00-14:00".to_owned()));
        // Touching the 21:30 end of tonight's window does not make it busy.
        assert!(slots.contains(&"오늘 19:00-21:30".to_owned()));
        let clash = free_slots(&[ev(ms(2030, 11, 9, 21, 29), ms(2030, 11, 9, 22, 0))], now);
        assert!(!clash.contains(&"오늘 19:00-21:30".to_owned()));
    }
    #[tokio::test]
    async fn downloads_a_feed_and_serves_it_from_cache() {
        let now = Utc::now().timestamp_millis();
        let day = Utc::now().format("%Y%m%d").to_string();
        let base = serve(
            feed(&format!(
                "BEGIN:VEVENT\r\nSUMMARY:Standup\r\nDTSTART:{day}T230000Z\r\nEND:VEVENT\r\n"
            ))
            .into_bytes(),
        )
        .await;
        let url = format!("{base}/cal.ics");
        assert_eq!(fetch(&url, now, 7).await.len(), 1);
        let v = json!({"calendarIcsUrl":url});
        assert_eq!(upcoming(&v).len(), 1);
        assert!(upcoming(&json!({"calendarIcsUrl":"http://127.0.0.1:1/never.ics"})).is_empty());
        let merged = merge_slots(&v, vec![json!("내일 19:00-21:00")]).await;
        assert_eq!(merged.last().unwrap(), "내일 19:00-21:00");
        assert!(merged.iter().filter(|s| *s == "내일 19:00-21:00").count() == 1);
        assert!(merged.len() > 1);
    }
    #[tokio::test]
    async fn bad_sources_yield_no_events() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now().timestamp_millis();
        let huge = serve(vec![b'x'; MAX_BYTES + 1]).await;
        assert!(fetch(&format!("{huge}/cal.ics"), now, 7).await.is_empty());
        assert!(
            fetch(&format!("{huge}/missing.ics"), now, 7)
                .await
                .is_empty()
        );
        assert!(fetch("ftp://example.com/a.ics", now, 7).await.is_empty());
        assert!(fetch("   ", now, 7).await.is_empty());
        assert!(
            fetch("http://user:pw@127.0.0.1:1/a.ics", now, 7)
                .await
                .is_empty()
        );
        assert!(fetch(dir.path().to_str().unwrap(), now, 7).await.is_empty());
        let big = dir.path().join("big.ics");
        std::fs::write(&big, vec![b'x'; MAX_BYTES + 1]).unwrap();
        assert!(fetch(big.to_str().unwrap(), now, 7).await.is_empty());
        // Like the TS server, an unreadable calendar counts as empty: every lunch and dinner
        // window is offered, followed by the vault's own slots.
        let v = json!({"calendarIcsUrl":format!("{huge}/missing.ics")});
        let merged = merge_slots(&v, vec![json!("a")]).await;
        assert_eq!(merged.last().unwrap(), "a");
        assert!(merged.len() > 1);
        assert_eq!(
            merge_slots(&json!({"calendarIcsUrl":""}), vec![json!("a")]).await,
            vec![json!("a")]
        );
    }
    #[tokio::test]
    async fn reads_a_local_file_and_follows_https_safe_redirects_only() {
        let dir = tempfile::tempdir().unwrap();
        let now = ms(2030, 11, 9, 0, 0);
        let path = dir.path().join("me.ics");
        std::fs::write(
            &path,
            feed("BEGIN:VEVENT\r\nSUMMARY:File\r\nDTSTART:20301110T100000Z\r\nEND:VEVENT\r\n"),
        )
        .unwrap();
        assert_eq!(fetch(path.to_str().unwrap(), now, 7).await.len(), 1);
        let body =
            feed("BEGIN:VEVENT\r\nSUMMARY:Hop\r\nDTSTART:20301110T100000Z\r\nEND:VEVENT\r\n");
        let router = Router::new()
            .route(
                "/final.ics",
                get(move || {
                    let b = body.clone();
                    async move { b }
                }),
            )
            .route(
                "/hop",
                get(|| async { (StatusCode::FOUND, [("location", "/final.ics")]) }),
            )
            .route(
                "/loop",
                get(|| async { (StatusCode::FOUND, [("location", "/loop")]) }),
            )
            .route(
                "/bad",
                get(|| async { (StatusCode::FOUND, [("location", "ftp://example.com/x")]) }),
            );
        let base = serve_test(router).await;
        assert_eq!(fetch(&format!("{base}/hop"), now, 7).await.len(), 1);
        assert!(fetch(&format!("{base}/loop"), now, 7).await.is_empty());
        assert!(fetch(&format!("{base}/bad"), now, 7).await.is_empty());
    }
}
