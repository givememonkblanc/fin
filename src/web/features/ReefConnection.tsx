import { useEffect, useState } from "react";
import type { ReefConnection as Connection } from "../../shared/types";
import { apiFetch } from "../api";
import { useLang, type Lang } from "../i18n";

const labels = {
  en: { online: "Connected", auth: "Auth failed", offline: "Offline", invalid: "Invalid response" },
  ko: { online: "연결됨", auth: "인증 실패", offline: "응답 없음", invalid: "응답 형식 확인 필요" },
};
const links = [
  ["runs", "Runs", "실행 기록"],
  ["compare", "Compare", "버전 비교"],
  ["audit", "Audit", "승인 이력"],
] as const;

function evaluation(e1: Extract<Connection, { enabled: true }>["e1"], lang: Lang) {
  if (!e1) return null;
  const { state, count, score, scoreInvalid } = e1;
  if (lang === "ko") {
    if (state === "off") return "E1 평가 경로 미설정";
    if (state === "stale") return `E1 원본 확인 실패 · 마지막 수집 ${count}/800건`;
    if (score) return `E1 정답 ${score.passed}/800건 (${(score.passed / 8).toFixed(2)}%) · 안전 위반 ${score.unsafe}건 · 목표 ${score.pass ? "달성" : "미달"}`;
    return `E1 수집 ${count}/800건` + (scoreInvalid ? " · 점수 검증 실패" : state === "complete" ? " · 채점 대기" : "");
  }
  if (state === "off") return "E1 eval path not set";
  if (state === "stale") return `E1 source unavailable · last collected ${count}/800`;
  if (score) return `E1 passed ${score.passed}/800 (${(score.passed / 8).toFixed(2)}%) · unsafe ${score.unsafe} · ${score.pass ? "Pass" : "Fail"}`;
  return `E1 collected ${count}/800` + (scoreInvalid ? " · score check failed" : state === "complete" ? " · awaiting score" : "");
}

export function ReefConnection() {
  const { lang, t } = useLang();
  const [data, setData] = useState<Connection | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function refresh() {
      if (document.hidden) return;
      const result = await apiFetch<Connection>("/api/reef/connection", { signal }).catch(() => null);
      if (!signal.aborted) setData(result);
    }
    void refresh();
    const timer = setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  const online = data?.enabled && data.connection === "online";
  const status =
    data === undefined
      ? t("Checking", "확인 중")
      : !data
        ? t("Unavailable", "조회 실패")
        : data.enabled
          ? labels[lang][data.connection]
          : t("Not configured", "미설정");
  return (
    <section aria-label={t("Reef execution tracing", "Reef 실행 추적")} className="fin-card fin-col fin-reef">
      <div className="fin-row">
        <strong>{t("Reef Execution Tracing", "Reef 실행 추적")}</strong>
        <span className={`fin-pill ${online ? "ok" : "warn"}`}>{status}</span>
        {data?.enabled && <span>{evaluation(data.e1, lang)}</span>}
      </div>
      {data?.enabled && (
        <div className="fin-row" style={{ justifyContent: "space-between" }}>
          <span className="fin-muted">
            {t(
              `Events · sent ${data.sent} · pending ${data.pending} · failed ${data.failed} · dropped ${data.dropped}`,
              `운영 이벤트 · 전송 ${data.sent} · 대기 ${data.pending} · 실패 ${data.failed} · 누락 ${data.dropped}`,
            )}
          </span>
          {online && (local ? <div className="fin-row">
            {links.map(([page, labelEn, labelKo]) => (
              <a className="fin-btn soft" key={page} href={`http://127.0.0.1:${data.port}/#${page}`}
                target="_blank" rel="noopener noreferrer">{t(labelEn, labelKo)} ↗</a>
            ))}
          </div> : <span className="fin-muted">{t("Detailed logs can be opened on the machine running Fin.", "상세 기록은 Fin 서버가 실행 중인 기기에서 열 수 있습니다.")}</span>)}
        </div>
      )}
    </section>
  );
}
