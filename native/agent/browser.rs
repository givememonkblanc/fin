use crate::*;
use futures_util::{SinkExt, StreamExt};
use tokio::{
    net::TcpStream,
    process::{Child, Command},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as Frame,
};

type Cdp = WebSocketStream<MaybeTlsStream<TcpStream>>;
#[derive(Default)]
pub struct Browser {
    child: Option<Child>,
    socket: Option<Cdp>,
    counter: u64,
    takeover: bool,
}
pub fn idle() -> V {
    json!({"active":false,"width":1280,"height":800,"url":"about:blank","title":"Idle","takeoverMode":false,"updatedAt":now()})
}
impl Browser {
    async fn send(&mut self, method: &str, args: V) -> Result<V> {
        self.counter += 1;
        let sock = self.socket.as_mut().context("disconnected")?;
        sock.send(Frame::Text(
            json!({"id":self.counter,"method":method,"params":args})
                .to_string()
                .into(),
        ))
        .await?;
        while let Some(f) = sock.next().await {
            if let Frame::Text(data) = f? {
                let mut v: V = serde_json::from_str(&data)?;
                if v["id"] == self.counter {
                    anyhow::ensure!(
                        v.get("error").is_none() && v["result"].get("exceptionDetails").is_none(),
                        "CDP failed"
                    );
                    return Ok(v["result"].take());
                }
            }
        }
        anyhow::bail!("disconnected")
    }
    async fn launch(&mut self, a: &App, profile: PathBuf) -> Result<()> {
        if self.socket.is_some() {
            return Ok(());
        }

        store::directory(&profile)?;
        let port = profile.join("DevToolsActivePort");
        if port.exists() {
            std::fs::remove_file(&port)?;
        }
        let bin = env("FIN_CHROME_PATH").unwrap_or_else(|| {
            [
                "/usr/bin/chromium",
                "/usr/bin/google-chrome",
                "/usr/bin/chromium-browser",
            ]
            .into_iter()
            .find(|p| Path::new(p).is_file())
            .unwrap_or("chromium")
            .into()
        });
        let mut command = Command::new(bin);
        // A browser profile must not inherit the server's credentials or desktop session.
        #[cfg(unix)]
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &profile)
            .env("TMPDIR", &profile)
            .env("LANG", "C.UTF-8");
        command
            .args([
                "--headless=new",
                "--disable-gpu",
                "--lang=ko-KR",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                "--no-first-run",
                "--window-size=1280,800",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .kill_on_drop(true)
            .stderr(std::process::Stdio::null())
            .stdout(std::process::Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|_| err(503, "Chromium 경로를 확인해 주세요."))?;
        for _ in 0..240 {
            sleep(Duration::from_millis(80)).await;
            if child.try_wait()?.is_some() {
                break;
            }
            let Some(port) = std::fs::read_to_string(&port)
                .ok()
                .and_then(|s| s.lines().next()?.parse::<u16>().ok())
            else {
                continue;
            };
            let Ok(res) = a
                .http
                .get(format!("http://127.0.0.1:{port}/json/list"))
                .send()
                .await
            else {
                continue;
            };
            let tabs: Vec<V> = res.json().await?;
            if let Some(tab) = tabs.iter().find(|t| t["type"] == "page") {
                let (ws, _) = connect_async(txt(&tab["webSocketDebuggerUrl"])).await?;
                self.child = Some(child);
                self.socket = Some(ws);
                self.send("Page.enable", json!({})).await?;
                self.send(
                    "Emulation.setDeviceMetricsOverride",
                    json!({"width":1280,"height":800,"deviceScaleFactor":1,"mobile":false}),
                )
                .await?;
                return Ok(());
            }
        }
        Err(err(503, "Chromium 시작에 실패했습니다."))
    }
    async fn snapshot(&mut self, a: &App) -> Result<V> {
        let mut snap = V::Null;
        for _ in 0..14 {
            let r = self
                .send(
                    "Runtime.evaluate",
                    json!({"returnByValue":true,"expression":include_str!("inspect.js")}),
                )
                .await?;
            snap = r["result"]["value"].clone();
            if snap["loading"] != true {
                break;
            }
            sleep(Duration::from_millis(150)).await;
        }
        anyhow::ensure!(snap.is_object(), "invalid browser state");
        let r = self
            .send(
                "Page.captureScreenshot",
                json!({"format":"jpeg","quality":78}),
            )
            .await?;
        let shot = format!("data:image/jpeg;base64,{}", req(&r, "data")?);
        snap["screenshotDataUrl"] = json!(shot);
        if snap["humanGateDetected"].is_string() {
            self.takeover = true;
        }
        let frame = json!({"active":true,"url":snap["url"],"title":snap["title"],"width":1280,"height":800,"lastFrameDataUrl":shot,"takeoverMode":self.takeover,"takeoverReason":snap["humanGateDetected"],"updatedAt":now()});
        *a.frame.lock().unwrap() = frame.clone();
        a.emit(json!({"type":"browser_frame","state":frame}));
        Ok(json!({"snapshot":snap,"browser":frame}))
    }
    async fn act(&mut self, a: &App, op: &str, b: &V, agent: bool) -> Result<V> {
        if op == "stop" {
            if let Some(mut c) = self.child.take() {
                let _ = c.kill().await;
            }
            *self = Self::default();
            *a.frame.lock().unwrap() = idle();
            a.changed();
            return Ok(json!({"browser":idle()}));
        }
        if agent && self.takeover {
            return Err(err(409, "직접 조작을 마친 뒤 다시 요청해 주세요."));
        }
        if op == "open" {
            web_url(req(b, "url")?)?;
            self.launch(a, a.dir.join("browser-rust")).await?;
        }
        if self.socket.is_none() {
            return Err(err(409, "페이지를 먼저 열어 주세요."));
        }
        match op {
            "open" => {
                let result = self.send("Page.navigate", json!({"url":b["url"]})).await?;
                if result["errorText"].is_string() {
                    return Err(err(502, "페이지를 열지 못했어요."));
                }
            }
            "click" => {
                let (x, y) = (
                    b["x"].as_f64().unwrap_or(-1.),
                    b["y"].as_f64().unwrap_or(-1.),
                );
                if !(0.0..1280.0).contains(&x) || !(0.0..800.0).contains(&y) {
                    return Err(err(400, "화면 좌표를 확인해 주세요."));
                }
                for event in ["mousePressed", "mouseReleased"] {
                    self.send(
                        "Input.dispatchMouseEvent",
                        json!({"type":event,"button":"left","clickCount":1,"x":x,"y":y}),
                    )
                    .await?;
                }
            }
            "scroll" => {
                self.send("Input.dispatchMouseEvent",json!({"type":"mouseWheel","x":640,"y":400,"deltaX":0,"deltaY":b["deltaY"].as_i64().context("scroll")?})).await?;
            }
            "type" | "key" => {
                if op == "type" {
                    self.send("Input.insertText", json!({"text":req(b,"text")?}))
                        .await?;
                }
                if op == "key" || b["submit"] == true {
                    let key = if op == "key" { req(b, "key")? } else { "Enter" };
                    let code = match key {
                        "Enter" => 13,
                        "Tab" => 9,
                        "Escape" => 27,
                        "Backspace" => 8,
                        "ArrowDown" => 40,
                        "ArrowUp" => 38,
                        _ => return Err(err(400, "지원하지 않는 키입니다.")),
                    };
                    for ev in ["keyDown", "keyUp"] {
                        self.send(
                            "Input.dispatchKeyEvent",
                            json!({"type":ev,"key":key,"code":key,"windowsVirtualKeyCode":code}),
                        )
                        .await?;
                    }
                }
            }
            "reload" => {
                self.send("Page.reload", json!({})).await?;
            }
            "back" => {
                self.send("Runtime.evaluate", json!({"expression":"history.back()"}))
                    .await?;
            }
            "takeover" => self.takeover = b["enabled"] == true,
            "frame" | "snapshot" => {}
            _ => return Err(err(404, "브라우저 작업을 확인해 주세요.")),
        }
        if !matches!(op, "frame" | "snapshot" | "takeover") {
            sleep(Duration::from_millis(420)).await;
        }
        self.snapshot(a).await
    }
}
pub async fn run(a: &App, op: &str, b: &V, agent: bool) -> Result<V> {
    let mut browser = a.browser.lock().await;
    timeout(
        Duration::from_secs(if op == "open" { 25 } else { 18 }),
        browser.act(a, op, b, agent),
    )
    .await
    .map_err(|_| {
        err(
            504,
            "브라우저 응답 시간이 초과됐습니다. 다시 실행하지 않았어요.",
        )
    })?
}
impl Browser {
    pub async fn read_background(&mut self, a: &App, url: &str) -> Result<String> {
        let profile = a.dir.join(id());
        let result = timeout(Duration::from_secs(20), async {
            self.launch(a, profile.clone()).await?;
            let nav = self.send("Page.navigate", json!({"url":url})).await?;
            anyhow::ensure!(nav["errorText"].is_null(), "navigation failed");
            sleep(Duration::from_millis(600)).await;
            for _ in 0..14 {
                let r = self
                    .send(
                        "Runtime.evaluate",
                        json!({"expression":include_str!("inspect.js"),"returnByValue":true}),
                    )
                    .await?;
                let page = &r["result"]["value"];
                if page["humanGateDetected"].is_string() {
                    return Err(err(409, "직접 조작이 필요합니다."));
                }
                if page["loading"] == false && txt(&page["url"]).starts_with("http") {
                    return Ok(txt(&page["textExcerpt"]).to_string());
                }
                sleep(Duration::from_millis(150)).await;
            }
            Err(err(504, "페이지를 읽지 못했습니다."))
        })
        .await;
        if let Some(mut c) = self.child.take() {
            let _ = c.kill().await;
        }
        let _ = std::fs::remove_dir_all(profile);
        result?
    }
}
