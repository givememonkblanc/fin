//! First-run check: is an AI model reachable through the installed Manta CLI?
//! It runs `manta doctor` (read-only), turns each provider line into a ready/not-ready
//! item and caches the answer briefly. The web client shows a getting-started card
//! while nothing is ready, and chat failures point to it.
use crate::*;
use std::sync::{LazyLock, Mutex as StdMutex};
use std::time::Instant;

const CACHE_SECS: u64 = 15;
const NEGATIVE: [&str; 5] = [
    "not set",
    "not signed in",
    "not found",
    "not installed",
    "not running",
];

static CACHE: LazyLock<StdMutex<Option<(Instant, V)>>> = LazyLock::new(Default::default);

fn item(name: &str, detail: &str) -> V {
    let d = detail.trim().trim_matches('`');
    let ready = !NEGATIVE.iter().any(|n| d.to_lowercase().contains(n));
    json!({"name":name.trim(),"ready":ready,"detail":d})
}

/// Parses the markdown bullet list printed by `manta doctor`.
/// Lines with several providers (`openai=not set | anthropic=set`) become one item each.
pub fn parse(doctor: &str) -> Vec<V> {
    let mut out = vec![];
    for line in doctor.lines() {
        let Some(line) = line.trim().strip_prefix("- ") else {
            continue;
        };
        let Some((head, rest)) = line.split_once(": ") else {
            continue;
        };
        if matches!(head, "Workspace" | "Last selected" | "Config") {
            continue;
        }
        if rest.contains('=') {
            for part in rest.split(" | ") {
                if let Some((k, v)) = part.split_once('=') {
                    out.push(item(&format!("{head} {}", k.trim()), v));
                }
            }
        } else {
            out.push(item(head, rest));
        }
    }
    out
}

pub fn summarize(doctor: Option<&str>) -> V {
    let Some(text) = doctor else {
        return json!({"mantaAvailable":false,"ready":false,"providers":[],
            "hint":"Manta 실행 파일을 찾지 못했어요. 릴리스 압축 파일의 run-fin.sh로 실행하거나 FIN_MANTA_BIN을 지정하세요."});
    };
    let providers = parse(text);
    let ready = providers.iter().any(|p| p["ready"] == true);
    json!({"mantaAvailable":true,"ready":ready,"providers":providers,
        "hint": if ready { "" } else { "연결된 AI 모델이 없어요. 아래 중 하나를 설정한 뒤 다시 확인하세요." }})
}

async fn doctor() -> Option<String> {
    let bin = agent::binary()?;
    let run = tokio::process::Command::new(bin)
        .arg("doctor")
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(8), run)
        .await
        .ok()?
        .ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Cached for a few seconds so the page and chat errors can ask freely.
pub async fn check(force: bool) -> V {
    if !force {
        if let Some((at, v)) = CACHE.lock().unwrap().as_ref() {
            if at.elapsed().as_secs() < CACHE_SECS {
                return v.clone();
            }
        }
    }
    let v = summarize(doctor().await.as_deref());
    *CACHE.lock().unwrap() = Some((Instant::now(), v.clone()));
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMPTY: &str = "**Manta Doctor**\n- Workspace: `/x` (sessions: 0 here / 0 total)\n- Last selected: `(none saved)`\n- ChatGPT (Native OAuth): not signed in (`/login chatgpt`)\n- OpenAI (Codex CLI): not found | auth: not signed in\n- Google (AGY CLI): not found\n- API keys: openai=not set | anthropic=not set | gemini=not set\n- Local: ollama=not installed | remora=not running\n- Config: `/c/config.toml` (MCP: 0, LSP: 0, permissions: 0)\n";

    #[test]
    fn nothing_configured_is_not_ready() {
        let v = summarize(Some(EMPTY));
        assert_eq!(v["ready"], false);
        assert_eq!(v["mantaAvailable"], true);
        let names: Vec<_> = v["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap().to_owned())
            .collect();
        assert!(names.contains(&"API keys openai".to_owned()), "{names:?}");
        assert!(names.contains(&"Local ollama".to_owned()));
        assert!(
            !names
                .iter()
                .any(|n| n.starts_with("Workspace") || n.starts_with("Config"))
        );
    }

    #[test]
    fn one_ready_provider_is_enough() {
        for ok in [
            "- API keys: openai=set | anthropic=not set | gemini=not set",
            "- Local: ollama=not installed | remora=running (127.0.0.1:8343)",
            "- ChatGPT (Native OAuth): signed in as someone",
        ] {
            let text = EMPTY
                .lines()
                .filter(|l| !l.contains(ok.split(':').next().unwrap()))
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
                + ok;
            assert_eq!(summarize(Some(&text))["ready"], true, "{ok}");
        }
    }

    #[test]
    fn missing_manta_is_reported() {
        let v = summarize(None);
        assert_eq!(
            (v["mantaAvailable"].clone(), v["ready"].clone()),
            (json!(false), json!(false))
        );
        assert!(v["hint"].as_str().unwrap().contains("FIN_MANTA_BIN"));
    }
}
