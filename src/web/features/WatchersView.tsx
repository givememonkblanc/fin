import React, { useState } from "react";
import { BellRing, Plus, RefreshCw, Trash2 } from "../components/Icons";

import type { WatcherItem } from "../../shared/types";
import { useAction } from "../useAction";
import { watcherError } from "../../shared/validation";
import { apiFetch } from "../api";
import { localeFor, useLang } from "../i18n";

interface WatchersViewProps {
  watchers: WatcherItem[];
  onBook: (id: string) => void;
  onRefresh: () => Promise<void>;
}

export function WatchersView({ watchers, onRefresh, onBook }: WatchersViewProps) {
  const { lang, t } = useLang();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState<WatcherItem["kind"]>("keyword_absent");
  const [renderMode, setRenderMode] = useState<"http" | "cdp">("http");
  const [targetValue, setTargetValue] = useState(() => (lang === "ko" ? "매진" : "Sold out"));
  const [intervalSec, setIntervalSec] = useState(180);
  const [busyId, setBusyId] = useState<string | null>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const invalid = watcherError(url, kind, targetValue, intervalSec, lang);
    if (invalid) throw new Error(invalid);
    await apiFetch("/api/watchers", {
      method: "POST",
      body: JSON.stringify({
        name: name.trim() || t("Web Watcher", "웹 감시"),
        url: url.trim(),
        kind,
        renderMode,
        targetValue: targetValue.trim(),
        intervalSec,
      }),
    });
    setName("");
    setUrl("");
    await onRefresh();
  };

  const checkNow = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/watchers/${encodeURIComponent(id)}/check`, { method: "POST" });
      await onRefresh();
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    await apiFetch(`/api/watchers/${encodeURIComponent(id)}`, { method: "DELETE" });
    await onRefresh();
  };

  return (
    <div className="fin-content">
      <div className="fin-container">
        {error && <div role="alert">{error}</div>}
        <form className="fin-card fin-col" onSubmit={(e) => void run(() => create(e))}>
          <div className="fin-card-title">
            <BellRing size={16} /> {t("Add background watcher (tickets · prices · changes)", "백그라운드 감시 등록 (취소표 · 가격 · 변경)")}
          </div>
          <div className="fin-muted">
            {t(
              "When the condition matches, Fin surfaces a proactive suggestion card at the top of Chat.",
              "조건이 감지되면 채팅 화면 상단에 사전 제안(Proactive Suggestion) 카드를 띄워드립니다.",
            )}
          </div>
          <div className="fin-row">
            <input
              className="fin-input"
              style={{ flex: 1, minWidth: 160 }}
              placeholder={t("Watcher name (e.g. Concert tickets, AirPods price)", "감시 이름 (예: KTX 취소표, AirPods 최저가)")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <select
              className="fin-select"
              style={{ width: 210 }}
              value={kind}
              onChange={(e) => setKind(e.target.value as WatcherItem["kind"])}
            >
              <option value="keyword_absent">{t("Keyword disappears (e.g. Sold out)", "키워드 사라짐 (매진 해제)")}</option>
              <option value="keyword_present">{t("Keyword appears (e.g. Available)", "키워드 등장 (예매 가능)")}</option>
              <option value="price_below">{t("Price drops below", "가격 이하 감지 (원)")}</option>
              <option value="text_change">{t("Page text changes", "페이지 내용 변경")}</option>
            </select>
            <select
              className="fin-select"
              style={{ width: 135 }}
              value={renderMode}
              onChange={(e) => setRenderMode(e.target.value as "http" | "cdp")}
              title={t("Use CDP browser mode for SPA/JS dynamic pages", "SPA/JS 동적 사이트는 CDP 브라우저 모드 사용")}
            >
              <option value="http">{t("HTTP (fast)", "HTTP 고속")}</option>
              <option value="cdp">CDP (SPA/JS)</option>
            </select>
          </div>
          <div className="fin-row">
            <input
              className="fin-input"
              style={{ flex: 2, minWidth: 200 }}
              placeholder={t("URL to watch (https://...)", "감시할 URL (https://...)")}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              required
            />
            <input
              className="fin-input"
              style={{ flex: 1, minWidth: 120 }}
              placeholder={t("Target keyword / price", "목표 키워드 / 가격")}
              disabled={kind === "text_change"}
              value={targetValue}
              onChange={(e) => setTargetValue(e.target.value)}
            />
            <input
              className="fin-input"
              type="number"
              min={15}
              max={86400}
              style={{ width: 92 }}
              value={intervalSec || ""}
              required
              onChange={(e) => setIntervalSec(Number(e.target.value))}
              title={t("Check interval (seconds)", "체크 주기(초)")}
            />
            <button type="submit" className="fin-btn primary">
              <Plus size={14} /> {t("Add", "등록")}
            </button>
          </div>
        </form>

        {watchers.length === 0 ? (
          <div className="fin-card fin-muted" style={{ textAlign: "center", padding: 24 }}>
            {t("No background watchers registered yet.", "등록된 백그라운드 감시가 아직 없습니다.")}
          </div>
        ) : (
          watchers.map((w) => (
            <div key={w.id} className="fin-card fin-col">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>{w.name}</div>
                  <div className="fin-muted" style={{ fontSize: 12 }}>
                    {w.url} · {w.kind} ({w.targetValue || "-"}) · {t(`every ${w.intervalSec}s`, `매 ${w.intervalSec}초`)}
                  </div>
                </div>
                <span
                  className={`fin-pill ${
                    w.lastStatus === "triggered"
                      ? "warn"
                      : w.lastStatus === "ok"
                        ? "ok"
                        : w.lastStatus === "error"
                          ? "danger"
                          : ""
                  }`}
                >
                  {w.lastStatus}
                </span>
              </div>
              {w.lastStatus === "triggered" && (
                <div className="fin-muted">
                  <a href={w.url} target="_blank" rel="noreferrer">{t("Open source page", "원문 확인")}</a>
                  {w.lastCheckedAt && ` · ${new Date(w.lastCheckedAt).toLocaleString(localeFor(lang))}`}
                  {w.kind.startsWith("keyword_") && <div style={{ overflowWrap: "anywhere" }}>{w.lastSnapshot?.slice(0, 160)}</div>}
                </div>
              )}
              {w.lastError && (
                <div className="fin-pill danger" style={{ borderRadius: 8 }}>
                  {w.lastError}
                </div>
              )}
              <div className="fin-row">
                <button
                  type="button"
                  className="fin-btn primary"
                  disabled={busyId === w.id}
                  onClick={() => void run(() => checkNow(w.id))}
                >
                  <RefreshCw size={13} /> {busyId === w.id ? t("Checking...", "확인 중...") : t("Check now", "지금 확인")}
                </button>
                {w.lastStatus === "triggered" && w.kind.startsWith("keyword_") && (
                  <button type="button" className="fin-btn dark" onClick={() => onBook(w.id)}>
                    {t("Prepare booking with friend", "친구와 예약 준비")}
                  </button>
                )}
                <button
                  type="button"
                  className="fin-btn danger"
                  onClick={() => void run(() => remove(w.id))}
                >
                  <Trash2 size={13} /> {t("Delete", "삭제")}
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
