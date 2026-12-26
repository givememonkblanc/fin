import { PhoneSettings } from "./PhoneSettings";
import { ReefConnection } from "./ReefConnection";
import { HarnessView } from "./HarnessView";
import React, { useState } from "react";
import { Activity, BookOpen, Cpu, Lock, Save, Send, ShieldCheck } from "../components/Icons";

import type {
  AuditLogItem,
  HeartbeatStatus,
  MantaStatusInfo,
  VaultProfile,
  PublicVault,
  VaultSecret,
} from "../../shared/types";
import { useAction } from "../useAction";
import { apiFetch } from "../api";
import { useLang } from "../i18n";

interface VaultViewProps {
  vault: PublicVault;
  memoryDocs: { "SOUL.md": string; "MEMORY.md": string; "HEARTBEAT.md": string };
  auditLog: AuditLogItem[];
  manta: MantaStatusInfo;
  telegram: { enabled: boolean; running: boolean; botUsername?: string };
  heartbeat: HeartbeatStatus;
  onRefresh: () => Promise<void>;
}

type SubTab = "engine" | "memory" | "harness" | "sentinel";
type DocName = "SOUL.md" | "MEMORY.md" | "HEARTBEAT.md";

export function VaultView({
  vault,
  memoryDocs,
  auditLog,
  manta,
  telegram,
  heartbeat,
  onRefresh,
}: VaultViewProps) {
  const { t } = useLang();
  const { error, run } = useAction();
  const [subTab, setSubTab] = useState<SubTab>("engine");
  const [edits, setEdits] = useState<Partial<VaultProfile>>({});
  const form = { ...vault, ...edits };
  const secretField = (key: VaultSecret, label: string, flex = 1) => {
    const configured = vault.configured[key];
    const removing = configured && edits[key] === "";
    const edit = (value?: string) => setEdits({ ...edits, [key]: value });
    return (
      <div style={{ flex, minWidth: 160 }}>
        <label>
          <div className="fin-muted">{label}</div>
          <input type="password" autoComplete="new-password" className="fin-input"
            placeholder={
              removing
                ? t("Will be removed on save", "저장 시 삭제")
                : configured
                  ? t("Configured · enter new value to replace", "설정됨 · 새 값 입력 시 교체")
                  : t("Not set", "미설정")
            }
            value={edits[key] ?? ""} onChange={(e) => edit(e.target.value.trim() || undefined)} />
        </label>
        {configured && (
          <button type="button" className="fin-btn soft" onClick={() => edit(removing ? undefined : "")}>
            {removing ? t("Cancel removal", "삭제 취소") : t("Remove saved value", "저장된 값 삭제")}
          </button>
        )}
      </div>
    );
  };
  const [cuisinesText, setCuisinesText] = useState<string>();
  const [slotsText, setSlotsText] = useState<string>();
  const [saved, setSaved] = useState(false);

  const [activeDoc, setActiveDoc] = useState<DocName>("MEMORY.md");
  const [drafts, setDrafts] = useState<Partial<Record<DocName, { base: string; content: string }>>>({});
  const draft = drafts[activeDoc];
  const stored = memoryDocs[activeDoc];
  const docContent = draft?.content ?? stored;
  const conflict = draft && draft.base !== stored && draft.content !== stored;
  const [docSaved, setDocSaved] = useState<DocName>();
  const [hbBusy, setHbBusy] = useState(false);
  const [notifState, setNotifState] = useState<string>(() =>
    typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  );

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    const payload = { ...edits };
    if (cuisinesText !== undefined) payload.preferredCuisines = cuisinesText.split(",").map((s) => s.trim()).filter(Boolean);
    if (slotsText !== undefined) payload.freeSlots = slotsText.split("\n").map((s) => s.trim()).filter(Boolean);
    await apiFetch("/api/vault", { method: "PUT", body: JSON.stringify(payload) });
    await onRefresh();
    setEdits((current) => current === edits ? {} : current);
    setCuisinesText((current) => current === cuisinesText ? undefined : current);
    setSlotsText((current) => current === slotsText ? undefined : current);
    setSaved(true);
    setTimeout(() => setSaved(false), 1800);
  };

  const handleSaveDoc = async () => {
    try {
      await apiFetch(`/api/memory/${encodeURIComponent(activeDoc)}`, {
        method: "PUT",
        body: JSON.stringify({ content: docContent, expectedContent: stored }),
      });
    } finally {
      await onRefresh();
    }
    setDrafts((current) => {
      const next = current[activeDoc];
      if (!next) return current;
      return { ...current, [activeDoc]: next === draft ? undefined : { ...next, base: docContent } };
    });
    setDocSaved(activeDoc);
  };

  const runHeartbeatNow = async () => {
    setHbBusy(true);
    try {
      await apiFetch("/api/heartbeat/run", { method: "POST" });
      await onRefresh();
    } finally {
      setHbBusy(false);
    }
  };

  return (
    <div className="fin-content">
      <div className="fin-container">
        {error && <div role="alert">{error}</div>}
        <div className="fin-row">
          <button
            type="button"
            className={`fin-btn ${subTab === "engine" ? "dark" : ""}`}
            onClick={() => setSubTab("engine")}
          >
            <Cpu size={14} /> {t("Manta Engine · Channels", "Manta 엔진 · 채널")}
          </button>
          <button
            type="button"
            className={`fin-btn ${subTab === "memory" ? "dark" : ""}`}
            onClick={() => setSubTab("memory")}
          >
            <BookOpen size={14} /> {t("Memory (.md)", "투명 메모리 (.md)")}
          </button>
          <button
            type="button"
            className={`fin-btn ${subTab === "harness" ? "dark" : ""}`}
            onClick={() => setSubTab("harness")}
          >
            {t("Tools · Instructions · Skills", "도구 · 지침 · 스킬")}
          </button>
          <button
            type="button"
            className={`fin-btn ${subTab === "sentinel" ? "dark" : ""}`}
            onClick={() => setSubTab("sentinel")}
          >
            <ShieldCheck size={14} /> {t(`Sentinel Audit (${auditLog.length})`, `Sentinel 감사 (${auditLog.length})`)}
          </button>
        </div>

        {(subTab === "engine" || subTab === "harness") && <ReefConnection />}
        {subTab === "harness" && <HarnessView />}
        {subTab === "engine" && <PhoneSettings vault={vault} onRefresh={onRefresh} />}

        {subTab === "engine" && (
          <form className="fin-col" onSubmit={(e) => void run(() => handleSaveVault(e))}>
            <div className="fin-card fin-col">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div className="fin-card-title" style={{ margin: 0 }}>
                  <Cpu size={16} /> {t("Manta Core Engine (Rust)", "Manta Core 엔진 (Rust · 단일 코어)")}
                </div>
                <span className={`fin-pill ${manta.available ? "ok" : "warn"}`}>
                  {manta.available ? t("manta available", "manta 연결 가능") : t("manta not installed", "manta 미설치")}
                </span>
              </div>
              <div className="fin-muted" style={{ fontSize: 12.5 }}>
                {t(
                  "LLM providers (`agy`/`codex`/Anthropic/Gemini/OpenAI/Ollama) and MCP servers are shared from Manta config (`~/.config/rustcode/config.toml`).",
                  "LLM 프로바이더(`agy`/`codex`/Anthropic/Gemini/OpenAI/Ollama)와 MCP 서버는 모두 Manta 설정(`~/.config/rustcode/config.toml`)을 공유합니다.",
                )}
                {manta.binaryPath && (
                  <div style={{ marginTop: 4 }}>
                    {t("Binary", "바이너리")}: <code>{manta.binaryPath}</code>
                  </div>
                )}
              </div>
              <div className="fin-row">
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">Manta Backend (`manta --acp --backend`)</div>
                  <select
                    className="fin-select"
                    value={form.mantaBackend}
                    onChange={(e) =>
                      setEdits({
                        ...edits,
                        mantaBackend: e.target.value as VaultProfile["mantaBackend"],
                      })
                    }
                  >
                    <option value="auto">{t("Auto (Manta config.toml default)", "Auto (Manta config.toml 기본값)")}</option>
                    <option value="agy">AGY (Official agy acp)</option>
                    <option value="codex">Codex (Official codex app-server)</option>
                    <option value="native">Native (Anthropic / Gemini / OpenAI / Ollama)</option>
                  </select>
                </label>
              </div>
              <div className="fin-row">
                <label style={{ flex: 2 }}>
                  <div className="fin-muted">{t("Manta Hub URL (PC · Android device control)", "Manta Hub URL (PC · Android 기기 제어)")}</div>
                  <input
                    className="fin-input"
                    value={form.mantaHubUrl}
                    onChange={(e) => setEdits({ ...edits, mantaHubUrl: e.target.value })}
                  />
                </label>
                {secretField("mantaHubToken", "Manta Hub Token", 1)}
              </div>
            </div>

            <div className="fin-card fin-col">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div className="fin-card-title" style={{ margin: 0 }}>
                  <Activity size={16} /> {t("Heartbeat Check", "Heartbeat 자율 기상")}
                </div>
                <button
                  type="button"
                  className="fin-btn dark"
                  disabled={hbBusy}
                  onClick={() => void run(() => runHeartbeatNow())}
                >
                  {hbBusy ? t("Checking...", "점검 중...") : t("Run Heartbeat now", "지금 Heartbeat 실행")}
                </button>
              </div>
              <div className="fin-muted">
                {heartbeat.lastSummary || t("No heartbeat runs yet", "아직 실행 기록 없음")} ({t("interval", "주기")}: {heartbeat.intervalSec}s)
              </div>
            </div>

            <div className="fin-card fin-col">
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <div className="fin-card-title" style={{ margin: 0 }}>
                  <Send size={15} /> {t("Telegram Bot Gateway (remote chat & inline approvals)", "텔레그램 봇 게이트웨이 (원격 지시 & 인라인 승인)")}
                </div>
                <span className={`fin-pill ${telegram.running ? "ok" : ""}`}>
                  {telegram.running
                    ? `${t("Running", "실행 중")}${telegram.botUsername ? ` (@${telegram.botUsername})` : ""}`
                    : t("Disconnected", "미연결")}
                </span>
              </div>
              <div className="fin-row">
                {secretField("telegramBotToken", "Telegram Bot Token (@BotFather)", 2)}
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">{t("Allowed Chat ID (recommended)", "허용 Chat ID (보안 권장)")}</div>
                  <input
                    className="fin-input"
                    placeholder={t("Allowed chat ID (required on Rust)", "허용할 채팅 ID 입력 (Rust 필수)")}
                    value={form.telegramAllowedChatId}
                    onChange={(e) => setEdits({ ...edits, telegramAllowedChatId: e.target.value })}
                  />
                </label>
              </div>
            </div>

            <div className="fin-card fin-col">
              <div className="fin-card-title">
                <Lock size={16} /> {t("Personal Profile · A2A Schedule · Twilio Phone", "내 개인 프로필 · A2A 일정 · Twilio 전화")}
              </div>
              <div className="fin-row">
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">{t("Name", "이름")}</div>
                  <input
                    className="fin-input"
                    value={form.ownerName}
                    onChange={(e) => setEdits({ ...edits, ownerName: e.target.value })}
                  />
                </label>
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">{t("Location", "주요 활동 지역")}</div>
                  <input
                    className="fin-input"
                    value={form.location}
                    onChange={(e) => setEdits({ ...edits, location: e.target.value })}
                  />
                </label>
              </div>
              <label>
                <div className="fin-muted">{t("Preferred cuisines / places (comma-separated)", "선호 음식 / 장소 키워드 (쉼표 구분)")}</div>
                <input
                  className="fin-input"
                  value={cuisinesText ?? vault.preferredCuisines.join(", ")}
                  onChange={(e) => setCuisinesText(e.target.value)}
                />
              </label>
              <label>
                <div className="fin-muted">{t("Available time slots (one per line — for A2A scheduling)", "약속 가능한 빈 시간대 (한 줄에 하나씩 — A2A 협상용)")}</div>
                <textarea
                  className="fin-textarea"
                  rows={3}
                  value={slotsText ?? vault.freeSlots.join("\n")}
                  onChange={(e) => setSlotsText(e.target.value)}
                />
              </label>
              <div className="fin-row">
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">{t("Twilio SID (optional)", "Twilio SID (선택)")}</div>
                  <input
                    className="fin-input"
                    placeholder="AC..."
                    value={form.twilioAccountSid}
                    onChange={(e) => setEdits({ ...edits, twilioAccountSid: e.target.value })}
                  />
                </label>
                {secretField("twilioAuthToken", "Twilio Auth Token", 1)}
                <label style={{ flex: 1 }}>
                  <div className="fin-muted">{t("Twilio From Number", "Twilio 발신번호")}</div>
                  <input
                    className="fin-input"
                    placeholder="+1..."
                    value={form.twilioFromNumber}
                    onChange={(e) => setEdits({ ...edits, twilioFromNumber: e.target.value })}
                  />
                </label>
              </div>
              {secretField("calendarIcsUrl", t("Calendar .ics URL or local file path", "캘린더 .ics 구독 URL 또는 로컬 경로"), 1)}
              <label>
                <div className="fin-muted">{t("Public HTTPS URL (for Twilio realtime voice & A2A friend card, optional)", "공개 HTTPS URL (Twilio 양방향 음성 스트림 & 친구 A2A 명함용, 선택)")}</div>
                <input
                  className="fin-input"
                  placeholder="https://your-host.tailnet.ts.net"
                  value={form.publicBaseUrl}
                  onChange={(e) => setEdits({ ...edits, publicBaseUrl: e.target.value })}
                />
              </label>
              <div className="fin-row" style={{ justifyContent: "space-between" }}>
                <button
                  type="button"
                  className="fin-btn soft"
                  onClick={async () => {
                    if (typeof Notification !== "undefined") {
                      const perm = await Notification.requestPermission();
                      setNotifState(perm);
                    }
                  }}
                >
                  {t("Notifications", "알림 상태")}:{" "}
                  {notifState === "granted"
                    ? t("On ✓", "켜짐 ✓")
                    : notifState === "denied"
                      ? t("Blocked", "차단됨")
                      : t("Enable notifications", "알림 켜기")}
                </button>
                <button type="submit" className="fin-btn primary">
                  <Save size={14} /> {saved ? t("Saved!", "저장 완료!") : t("Save settings", "설정 저장")}
                </button>
              </div>
            </div>
          </form>
        )}

        {subTab === "memory" && (
          <div className="fin-card fin-col">
            <div className="fin-card-title">
              <BookOpen size={16} /> {t("Transparent Markdown Memory (100% local files)", "투명 Markdown 메모리 (100% 로컬 파일)")}
            </div>
            <div className="fin-row">
              {(["MEMORY.md", "SOUL.md", "HEARTBEAT.md"] as DocName[]).map((doc) => (
                <button
                  key={doc}
                  type="button"
                  className={`fin-btn ${activeDoc === doc ? "dark" : ""}`}
                  onClick={() => { setDocSaved(undefined); setActiveDoc(doc); }}
                >
                  {doc}{drafts[doc] !== undefined ? " *" : ""}
                </button>
              ))}
            </div>
            <textarea
              className="fin-textarea"
              rows={13}
              style={{ fontFamily: "ui-monospace, SFMono-Regular, monospace", fontSize: 13 }}
              value={docContent}
              aria-label={t(`Edit ${activeDoc}`, `${activeDoc} 편집`)}
              onChange={(e) => {
                setDocSaved(undefined);
                const content = e.target.value;
                setDrafts((prev) => ({ ...prev, [activeDoc]: { base: prev[activeDoc]?.base ?? stored, content } }));
              }}
            />
            {conflict && (
              <div role="alert" className="fin-col">
                {t(
                  "This file was updated in another window. Compare your draft above with the saved version below.",
                  "다른 창에서 저장한 내용이 있습니다. 위의 내 초안과 아래 저장본을 비교해 주세요.",
                )}
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 220, overflow: "auto" }}>{stored}</pre>
                <button type="button" className="fin-btn" onClick={() => void run(async () => {
                  setDrafts((prev) => ({ ...prev, [activeDoc]: undefined }));
                })}>{t("Discard my draft and use saved", "내 초안 버리고 저장본 사용")}</button>
              </div>
            )}
            <div className="fin-row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="fin-btn primary" onClick={() => void run(() => handleSaveDoc())}>
                <Save size={14} />{" "}
                {conflict
                  ? t("Overwrite with my draft", "내 초안으로 덮어쓰기")
                  : docSaved === activeDoc && !draft
                    ? t("Saved!", "저장됨!")
                    : t(`Save ${activeDoc}`, `${activeDoc} 저장`)}
              </button>
            </div>
          </div>
        )}

        {subTab === "sentinel" && (
          <div className="fin-card fin-col">
            <div className="fin-card-title">
              <ShieldCheck size={16} /> {t("Sentinel Security Audit Log", "Sentinel 보안 감사 로그 (Taint Tracking & HITL)")}
            </div>
            {auditLog.length === 0 ? (
              <div className="fin-muted">{t("No tool audit events recorded yet.", "아직 기록된 도구 실행 감사 로그가 없습니다.")}</div>
            ) : (
              auditLog.map((a) => (
                <div
                  key={a.id}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 12,
                    background: "var(--surface-muted)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div className="fin-row" style={{ justifyContent: "space-between" }}>
                    <strong>{a.tool}</strong>
                    <div className="fin-row">
                      <span className="fin-pill">{a.risk}</span>
                      {a.tainted && <span className="fin-pill warn">tainted</span>}
                      <span
                        className={`fin-pill ${
                          a.decision === "allow"
                            ? "ok"
                            : a.decision === "require_approval"
                              ? "warn"
                              : "danger"
                        }`}
                      >
                        {a.decision}
                      </span>
                    </div>
                  </div>
                  <div className="fin-muted" style={{ fontSize: 12 }}>
                    {a.reason}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
