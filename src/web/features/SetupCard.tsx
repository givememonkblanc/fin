import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../api";

type Provider = { name: string; ready: boolean; detail: string };
type Setup = { mantaAvailable: boolean; ready: boolean; providers: Provider[]; hint: string };

/** Shown on the empty chat only while no AI model is reachable, so a first run is never a dead end. */
export function SetupCard() {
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
  return (
    <div className="fin-card" style={{ padding: "20px 22px", borderRadius: 24, marginTop: 14, textAlign: "left" }}>
      <div style={{ fontSize: 17, fontWeight: 800, marginBottom: 6 }}>시작하기 · AI 모델을 연결하세요</div>
      <div className="fin-muted" style={{ marginBottom: 12 }}>{setup.hint}</div>
      {setup.mantaAvailable && (
        <ol style={{ margin: "0 0 12px", paddingLeft: 20, lineHeight: 1.7 }}>
          <li>
            <b>ChatGPT 계정</b>: 터미널에서 <code>manta</code>를 실행하고 <code>/login chatgpt</code>를 입력합니다. 릴리스 압축 파일에서는 <code>./manta</code>입니다.
          </li>
          <li>
            <b>API 키</b>: <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code> 또는 <code>GEMINI_API_KEY</code>를 설정한 뒤 Fin을 다시 시작합니다.
          </li>
          <li>
            <b>내 컴퓨터의 모델</b>: Ollama를 설치해 실행합니다.
          </li>
        </ol>
      )}
      {setup.providers.length > 0 && (
        <details style={{ margin: "0 0 12px", fontSize: 13 }} className="fin-muted">
          <summary style={{ cursor: "pointer" }}>자세한 연결 상태</summary>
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
        {checking ? "확인 중…" : "다시 확인"}
      </button>
    </div>
  );
}
