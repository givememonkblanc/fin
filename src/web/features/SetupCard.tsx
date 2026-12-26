import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../api";
import { useLang } from "../i18n";

type Provider = { name: string; ready: boolean; detail: string };
type Setup = { mantaAvailable: boolean; ready: boolean; providers: Provider[]; hint: string };

/** Shown on the empty chat only while no AI model is reachable, so a first run is never a dead end. */
export function SetupCard() {
  const { t } = useLang();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async (refresh: boolean) => {
    setChecking(true);
    const result = await apiFetch<Setup>(`/api/setup${refresh ? "?refresh=1" : ""}`).catch(() => null);
    setSetup(result);
    setChecking(false);
  }, []);
  useEffect(() => {
    void load(false);
  }, [load]);

  if (!setup || setup.ready) return null;
  const hint = setup.mantaAvailable
    ? t(
        "No AI model is connected yet. Set up one of the options below, then click Check again.",
        setup.hint || "연결된 AI 모델이 없어요. 아래 중 하나를 설정한 뒤 다시 확인하세요.",
      )
    : t(
        "Manta executable not found. Start Fin via run-fin.sh from the release archive or set FIN_MANTA_BIN.",
        setup.hint || "Manta 실행 파일을 찾지 못했어요. 릴리스 압축 파일의 run-fin.sh로 실행하거나 FIN_MANTA_BIN을 지정하세요.",
      );

  return (
    <div className="fin-card" style={{ padding: "20px 22px", borderRadius: 24, marginTop: 14, textAlign: "left" }}>
      <div style={{ fontSize: 17, fontWeight: 800, marginBottom: 6 }}>
        {t("Getting started · Connect an AI model", "시작하기 · AI 모델을 연결하세요")}
      </div>
      <div className="fin-muted" style={{ marginBottom: 12 }}>{hint}</div>
      {setup.mantaAvailable && (
        <ol style={{ margin: "0 0 12px", paddingLeft: 20, lineHeight: 1.7 }}>
          <li>
            <b>{t("ChatGPT account", "ChatGPT 계정")}</b>:{" "}
            {t("Run ", "터미널에서 ")}<code>manta</code>
            {t(" in your terminal and enter ", "를 실행하고 ")}<code>/login chatgpt</code>
            {t(". In a release archive, use ", "를 입력합니다. 릴리스 압축 파일에서는 ")}<code>./manta</code>
            {t(".", "입니다.")}
          </li>
          <li>
            <b>{t("API key", "API 키")}</b>: <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>{" "}
            {t("or", "또는")} <code>GEMINI_API_KEY</code>
            {t(" — set one and restart Fin.", "를 설정한 뒤 Fin을 다시 시작합니다.")}
          </li>
          <li>
            <b>{t("Local model", "내 컴퓨터의 모델")}</b>: {t("Install and start Ollama.", "Ollama를 설치해 실행합니다.")}
          </li>
        </ol>
      )}
      {setup.providers.length > 0 && (
        <details style={{ margin: "0 0 12px", fontSize: 13 }} className="fin-muted">
          <summary style={{ cursor: "pointer" }}>{t("Provider status details", "자세한 연결 상태")}</summary>
          <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0 }}>
            {setup.providers.map((p) => (
              <li key={p.name}>
                {p.ready ? "✓" : "–"} {p.name}: {p.detail}
              </li>
            ))}
          </ul>
        </details>
      )}
      <button className="fin-btn soft" disabled={checking} onClick={() => void load(true)}>
        {checking ? t("Checking…", "확인 중…") : t("Check again", "다시 확인")}
      </button>
    </div>
  );
}
