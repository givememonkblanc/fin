//! Proactive heartbeat: wakes periodically, re-checks enabled watchers, reads the
//! HEARTBEAT.md checklist and pending approvals, appends a line to the daily log and
//! surfaces at most one "pending approvals" suggestion. It never acts on anything:
//! it only reads, checks watchers (the same read-only check the user can trigger) and
//! writes a suggestion row that still needs the user to accept it.
use crate::*;
use std::io::Write;
use std::sync::{Mutex as StdMutex, OnceLock};
use store::{one, rows};

const DEFAULT_INTERVAL_SEC: u64 = 600;
const MIN_INTERVAL_SEC: u64 = 30;
const TITLE_MARK: &str = "미처리 승인";

static RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn state() -> &'static StdMutex<V> {
    static STATE: OnceLock<StdMutex<V>> = OnceLock::new();
    STATE.get_or_init(|| StdMutex::new(json!({"enabled":false,"intervalSec":DEFAULT_INTERVAL_SEC})))
}

/// `{enabled, intervalSec, lastRunAt?, lastSummary?}` as the web client expects.
pub fn status() -> V {
    state().lock().unwrap().clone()
}

fn interval_sec() -> u64 {
    env("FIN_HEARTBEAT_INTERVAL_SEC")
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_INTERVAL_SEC)
        .max(MIN_INTERVAL_SEC)
}

/// Starts the periodic runner. The first run happens after one interval, like the
/// Bun server. Callers must not call this while `FIN_PAUSE_AUTOMATION=1`.
pub fn start(a: App) {
    let every = interval_sec();
    {
        let mut s = state().lock().unwrap();
        s["enabled"] = json!(true);
        s["intervalSec"] = json!(every);
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(every)).await;
            let _ = run_once(&a).await;
        }
    });
}

fn local_log(dir: &Path, entry: &str) -> Result<()> {
    let now = chrono::Local::now();
    let date = now.format("%Y-%m-%d").to_string();
    let folder = dir.join("memory/daily");
    store::directory(&folder)?;
    let file = folder.join(format!("{date}.md"));
    if file.is_symlink() {
        return Err(err(409, "메모리 링크를 쓸 수 없습니다."));
    }
    let header = if file.exists() {
        String::new()
    } else {
        format!("# Fin Daily Log ({date})\n\n")
    };
    let mut open = std::fs::OpenOptions::new();
    open.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    write!(
        open.open(file)?,
        "{header}- `{}` {}\n",
        now.format("%H:%M:%S"),
        entry.trim()
    )?;
    Ok(())
}

/// One heartbeat pass. Returns `{summary, suggestion?}`.
pub async fn run_once(a: &App) -> Result<V> {
    // The timer and POST /api/heartbeat/run must not both create the reminder.
    let _run = RUN.lock().await;
    let at = now();
    let checklist = store::docs(&a.dir)?["HEARTBEAT.md"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let (pending, watchers) = {
        let db = a.db();
        (
            rows(
                &db,
                "SELECT title FROM approvals WHERE status='pending' ORDER BY created_at DESC",
                [],
            )?,
            rows(
                &db,
                "SELECT id FROM watchers WHERE enabled=1 ORDER BY created_at DESC",
                [],
            )?,
        )
    };
    let (mut triggered, mut failed) = (0, 0);
    for w in &watchers {
        // A watcher that is already being checked or was just deleted is skipped.
        if let Ok(r) = jobs::check(a, txt(&w["id"])).await {
            match txt(&r["watcher"]["lastStatus"]) {
                "error" => failed += 1,
                "triggered" => triggered += 1,
                _ => {}
            }
        }
    }
    let unchecked = checklist
        .lines()
        .filter(|l| l.trim().starts_with("- [ ]"))
        .count();
    let mut parts = vec![];
    if !pending.is_empty() {
        parts.push(format!("대기 중인 승인 {}건", pending.len()));
    }
    if triggered > 0 {
        parts.push(format!("감시 조건 감지 {triggered}건"));
    }
    if failed > 0 {
        parts.push(format!("감시 확인 실패 {failed}건"));
    }
    if parts.is_empty() {
        parts.push(format!(
            "감시 {}건 정상 · 체크리스트 {unchecked}개 확인 완료",
            watchers.len()
        ));
    }
    let summary = format!("Heartbeat 점검 완료: {}", parts.join(", "));
    {
        let mut s = state().lock().unwrap();
        s["lastRunAt"] = json!(at);
        s["lastSummary"] = json!(summary);
    }
    local_log(&a.dir, &summary)?;

    let mut suggestion = V::Null;
    if !pending.is_empty() {
        let created = {
            let db = a.db();
            // Same window as the Bun server: only the latest 50 suggestions are considered.
            let existing = rows(
                &db,
                "SELECT id FROM (SELECT * FROM suggestions ORDER BY created_at DESC LIMIT 50) WHERE status='active' AND instr(title,?)>0 LIMIT 1",
                [TITLE_MARK],
            )?;
            if existing.is_empty() {
                let key = format!(
                    "sug_hb_{}",
                    &uuid::Uuid::new_v4().simple().to_string()[..10]
                );
                let body = pending
                    .iter()
                    .take(2)
                    .map(|p| txt(&p["title"]))
                    .collect::<Vec<_>>()
                    .join(" · ");
                db.execute(
                    "INSERT INTO suggestions(id,source,title,body,prompt,status,created_at) VALUES(?,'calendar',?,?,?,'active',?)",
                    params![
                        key,
                        format!("{TITLE_MARK} {}건이 기다리고 있어요", pending.len()),
                        body,
                        "지금 대기 중인 승인 요청 목록을 요약해줘",
                        at
                    ],
                )?;
                Some(one(&db, "SELECT * FROM suggestions WHERE id=?", &key)?)
            } else {
                None
            }
        };
        if let Some(s) = created {
            a.emit(json!({"type":"suggestion_created","suggestion":s}));
            suggestion = s;
        }
    }
    a.changed();
    let mut out = json!({"summary":summary});
    if !suggestion.is_null() {
        out["suggestion"] = suggestion;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn site(status: u16, body: &'static str) -> String {
        let router = Router::new().route(
            "/",
            get(move || async move { (StatusCode::from_u16(status).unwrap(), body) }),
        );
        serve_test(router).await
    }

    #[tokio::test]
    async fn reminds_once_about_pending_approvals_and_logs() {
        let dir = tempfile::tempdir().unwrap();
        let a = test_app(dir.path());
        let calm = run_once(&a).await.unwrap();
        assert!(txt(&calm["summary"]).contains("감시 0건 정상"));
        assert!(calm.get("suggestion").is_none());
        for (key, title) in [("a1", "첫 승인"), ("a2", "둘째 승인"), ("a3", "셋째 승인")]
        {
            a.db().execute(
                "INSERT INTO approvals(id,thread_id,category,title,summary,details_json,status,created_at) VALUES(?, 'default','x',?,'s','{}','pending',?)",
                params![key, title, now() + key.len() as i64],
            ).unwrap();
        }
        let first = run_once(&a).await.unwrap();
        assert!(txt(&first["summary"]).contains("대기 중인 승인 3건"));
        let s = &first["suggestion"];
        assert!(txt(&s["title"]).contains("미처리 승인 3건"));
        assert!(txt(&s["id"]).starts_with("sug_hb_"));
        assert_eq!(s["source"], "calendar");
        assert_eq!(s["status"], "active");
        assert_eq!(s["prompt"], "지금 대기 중인 승인 요청 목록을 요약해줘");
        assert_eq!(s["body"].as_str().unwrap().matches(" · ").count(), 1);
        // an active reminder already exists: no duplicate
        let again = run_once(&a).await.unwrap();
        assert!(again.get("suggestion").is_none());
        let count: i64 = a
            .db()
            .query_row(
                "SELECT count(*) FROM suggestions WHERE title LIKE '%미처리 승인%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        // dismissed reminders can be raised again
        a.db()
            .execute("UPDATE suggestions SET status='dismissed'", [])
            .unwrap();
        assert!(run_once(&a).await.unwrap().get("suggestion").is_some());
        let log = std::fs::read_dir(dir.path().join("memory/daily"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let log = std::fs::read_to_string(log).unwrap();
        assert!(log.starts_with("# Fin Daily Log ("));
        assert_eq!(log.matches("Heartbeat 점검 완료").count(), 4);
        assert!(
            status()["lastSummary"]
                .as_str()
                .unwrap()
                .starts_with("Heartbeat 점검 완료")
        );
        assert!(status()["lastRunAt"].is_i64());
    }

    #[tokio::test]
    async fn counts_failed_and_triggered_watchers() {
        let dir = tempfile::tempdir().unwrap();
        let a = test_app(dir.path());
        let down = site(503, "temporarily unavailable").await;
        jobs::create_watch(&a, &json!({"name":"down","url":format!("{down}/"),"kind":"keyword_present","targetValue":"예매"})).unwrap();
        let r = run_once(&a).await.unwrap();
        assert!(txt(&r["summary"]).contains("감시 확인 실패 1건"));
        assert!(r.get("suggestion").is_none());
        let up = site(200, "<body>예매 가능</body>").await;
        jobs::create_watch(&a, &json!({"name":"up","url":format!("{up}/"),"kind":"keyword_present","targetValue":"예매"})).unwrap();
        let r = run_once(&a).await.unwrap();
        let s = txt(&r["summary"]);
        assert!(
            s.contains("감시 조건 감지 1건") && s.contains("감시 확인 실패 1건"),
            "{s}"
        );
        // disabled watchers are not checked
        a.db().execute("UPDATE watchers SET enabled=0", []).unwrap();
        let r = run_once(&a).await.unwrap();
        assert!(txt(&r["summary"]).contains("감시 0건 정상"));
    }

    #[tokio::test]
    async fn counts_unchecked_items_in_the_checklist() {
        let dir = tempfile::tempdir().unwrap();
        let a = test_app(dir.path());
        store::memory(
            &a.dir,
            "HEARTBEAT.md",
            &json!({"content":"# x\n- [ ] 하나\n  - [ ] 둘\n- [x] 끝\n- [ ]셋\n"}),
        )
        .unwrap();
        let r = run_once(&a).await.unwrap();
        assert!(
            txt(&r["summary"]).contains("체크리스트 3개"),
            "{}",
            r["summary"]
        );
    }

    #[test]
    fn interval_is_clamped() {
        assert!(interval_sec() >= MIN_INTERVAL_SEC);
    }
}
