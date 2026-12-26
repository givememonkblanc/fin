use crate::*;
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
#[derive(Default)]
pub struct Bot {
    pub status: Mutex<V>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}
struct Channel<'a> {
    a: &'a App,
    base: String,
    chat: i64,
    thread: String,
    offset_key: String,
}
pub fn reload(a: &App) -> Result<()> {
    let mut task = a.telegram.task.lock().unwrap();
    if let Some(previous) = task.take() {
        previous.abort()
    }
    let v = a.v()?;
    let token = txt(&v["telegramBotToken"]).trim().to_owned();
    let chat = txt(&v["telegramAllowedChatId"])
        .trim()
        .parse::<i64>()
        .unwrap_or(0);
    *a.telegram.status.lock().unwrap() = json!({"enabled":!token.is_empty(),"running":false});
    if chat == 0
        || !regex::Regex::new("^[0-9]+:[A-Za-z0-9_-]+$")?.is_match(&token)
        || env("FIN_PAUSE_AUTOMATION").as_deref() == Some("1")
    {
        return Ok(());
    }
    let app = a.clone();
    *task = Some(tokio::spawn(async move {
        let channel = Channel {
            a: &app,
            base: format!("https://api.telegram.org/bot{token}"),
            chat,
            thread: format!("tg_{chat}"),
            offset_key: format!("tg_offset_{:x}", Sha256::digest(token.as_bytes())),
        };
        channel.run().await
    }));
    Ok(())
}
impl Channel<'_> {
    async fn request(&self, method: &str, body: V) -> Result<V> {
        let v: V = self
            .a
            .http
            .post(format!("{}/{method}", self.base))
            .timeout(Duration::from_secs(32))
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        anyhow::ensure!(v["ok"] == true);
        Ok(v["result"].clone())
    }
    async fn send(&self, text: &str, approval: Option<&str>) -> Result<()> {
        let mut body = json!({"chat_id":self.chat,"text":clip(text,3900)});
        if let Some(id) = approval {
            body["reply_markup"] = json!({"inline_keyboard":[[{"text":"거부","callback_data":format!("reject:{id}")},{"text":"허용","callback_data":format!("approve:{id}")}]]});
        }
        self.request("sendMessage", body).await?;
        Ok(())
    }
    async fn handle(&self, u: &V, tx: &mpsc::Sender<String>) -> Result<()> {
        let cb = &u["callback_query"];
        if cb["message"]["chat"]["id"] == self.chat {
            let (choice, id) = req(cb, "data")?.split_once(':').context("button")?;
            anyhow::ensure!(matches!(choice, "approve" | "reject"));
            let p = store::one(&self.a.db(), "SELECT * FROM approvals WHERE id=?", id)?;
            anyhow::ensure!(p["threadId"] == self.thread && p["status"] == "pending");
            let result = services::resolve(self.a, id, choice == "approve").await?;
            let text = if result["approval"]["status"] == "approved" {
                "승인했어요."
            } else {
                "거부 또는 만료됐어요."
            };
            self.request(
                "answerCallbackQuery",
                json!({"callback_query_id":cb["id"],"text":text}),
            )
            .await?;
        } else if u["message"]["chat"]["id"] == self.chat {
            let text = req(&u["message"], "text")?;
            if text == "/heartbeat" {
                let hb = heartbeat::run_once(&self.a).await?;
                self.send(&format!("💓 {}", txt(&hb["summary"])), None)
                    .await?;
            } else if matches!(text, "/status" | "/briefing") {
                let v = self.a.v()?;
                let b = api::briefing(&self.a.db(), &v)?;
                let reply = format!(
                    "{} · 승인 대기 {}건 · 감시 {}건 · 감지 {}건",
                    txt(&b["dateLabel"]),
                    b["pendingApprovals"],
                    b["activeWatchers"],
                    b["triggeredWatchers"]
                );
                self.send(&reply, None).await?;
            } else if tx.try_send(text.to_string()).is_err() {
                self.send("대기열이 가득 찼어요. 잠시 후 다시 시도해 주세요.", None)
                    .await?
            }
        }
        Ok(())
    }
    async fn poll(&self, tx: mpsc::Sender<String>) {
        let mut wait = 1;
        loop {
            let result = self.session(&tx).await;
            if result.is_err() {
                *self.a.telegram.status.lock().unwrap() = json!({"enabled":true,"running":false});
                tokio::time::sleep(Duration::from_secs(wait)).await;
                wait = (wait * 2).min(30);
            }
        }
    }
    async fn session(&self, tx: &mpsc::Sender<String>) -> Result<()> {
        let me = self.request("getMe", json!({})).await?;
        let mut offset: i64 = self.a.db().query_row(
            "SELECT coalesce((SELECT CAST(value AS INTEGER) FROM kv WHERE key=?),0)",
            [&self.offset_key],
            |r| r.get(0),
        )?;
        *self.a.telegram.status.lock().unwrap() =
            json!({"enabled":true,"running":true,"botUsername":me["username"]});
        loop {
            let list=self.request("getUpdates",json!({"offset":offset,"timeout":20,"allowed_updates":["message","callback_query"]})).await?;
            for u in list.as_array().context("updates")? {
                let Some(next) = u["update_id"]
                    .as_i64()
                    .and_then(|n| n.checked_add(1))
                    .filter(|n| *n > offset)
                else {
                    continue;
                };
                // Persist before dispatch so a crash cannot replay a side effect.
                self.a.db().execute(
                    "INSERT OR REPLACE INTO kv VALUES(?,?)",
                    params![self.offset_key, next.to_string()],
                )?;
                offset = next;
                let _ = self.handle(u, tx).await;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }
    async fn run(&self) {
        let (tx, mut rx) = mpsc::channel::<String>(16);
        let mut events = self.a.events.subscribe();
        let work = async {
            while let Some(text) = rx.recv().await {
                let reply = match agent::chat(
                    self.a.clone(),
                    self.thread.clone(),
                    json!({"text":text}),
                    false,
                )
                .await
                {
                    Ok(m) => txt(&m["content"]).to_string(),
                    Err(e) => explain(&e).into(),
                };
                let _ = self.send(&reply, None).await;
            }
        };
        let approvals = async {
            loop {
                let event = match events.recv().await {
                    Ok(s) => s,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                };
                let Ok(v) = serde_json::from_str::<V>(&event) else {
                    continue;
                };
                let p = &v["approval"];
                if v["type"] == "approval_created" && p["threadId"] == self.thread {
                    let _ = self
                        .send(
                            &format!("{}\n{}", txt(&p["title"]), txt(&p["summary"])),
                            Some(txt(&p["id"])),
                        )
                        .await;
                }
            }
        };
        tokio::select! {_=self.poll(tx)=>{},_=work=>{},_=approvals=>{}}
    }
}

#[tokio::test]
async fn restrict_buttons_and_replay() {
    use axum::extract::Path as Route;
    let dir = tempfile::tempdir().unwrap();
    let a = test_app(dir.path());
    let (send, mut replies) = mpsc::channel(8);
    let router = Router::new().route(
        "/{method}",
        post(move |Route(method): Route<String>, Json(v): Json<V>| {
            let send = send.clone();
            async move {
                send.send((method, v)).await.unwrap();
                Json(json!({"ok":true,"result":{}}))
            }
        }),
    );
    let bot = Channel {
        a: &a,
        base: serve_test(router).await,
        chat: 22,
        thread: "tg_22".into(),
        offset_key: "test".into(),
    };
    let (tx, mut rx) = mpsc::channel(2);
    for chat in [12, 22] {
        bot.handle(
            &json!({"message":{"chat":{"id":chat},"text":"테스트"}}),
            &tx,
        )
        .await
        .unwrap();
    }
    assert_eq!(rx.try_recv().unwrap(), "테스트");
    assert!(rx.try_recv().is_err());
    store::thread(&a.db(), "tg_22", "Telegram").unwrap();
    for thread in ["default", "tg_22"] {
        let p = services::create_call(
            &a,
            &json!({"threadId":thread,"calleeName":"가상","phoneNumber":"000000000","goal":"문의"}),
            None,
        )
        .unwrap();
        let key = txt(&p["approval"]["id"]);
        bot.send("승인", Some(key)).await.unwrap();
        let (method, msg) = replies.recv().await.unwrap();
        assert_eq!(method, "sendMessage");
        let cb = json!({"callback_query":{"id":"example","message":{"chat":{"id":22}},"data":msg["reply_markup"]["inline_keyboard"][0][1]["callback_data"]}});
        assert_eq!(bot.handle(&cb, &tx).await.is_ok(), thread == "tg_22");
        if thread == "tg_22" {
            assert_eq!(replies.recv().await.unwrap().0, "answerCallbackQuery")
        }
        assert!(bot.handle(&cb, &tx).await.is_err());
        assert_eq!(
            store::one(&a.db(), "SELECT * FROM approvals WHERE id=?", key).unwrap()["status"],
            if thread == "tg_22" {
                "approved"
            } else {
                "pending"
            }
        );
    }
}
